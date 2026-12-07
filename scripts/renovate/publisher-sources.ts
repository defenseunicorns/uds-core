// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as yaml from "yaml";
import { publisherKey, type Dependency, type PublisherRelease } from "./shared-releases";

export interface VersionSources {
  lookup(dependency: Dependency): Promise<PublisherRelease[]>;
  readPreset(preset: string): Promise<string>;
}

/** Carry safe diagnostics without retaining raw causes that could expose credentials. */
class VersionSourceError extends Error {
  constructor(
    message: string,
    readonly details: string,
  ) {
    super(message);
  }
}

export function safeFailureDetails(error: unknown): string {
  if (error instanceof VersionSourceError) return error.details;
  if (!error || typeof error !== "object") return "details unavailable";

  const { code, signal, stderr } = error as { code?: unknown; signal?: unknown; stderr?: unknown };
  const details: string[] = [];
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255)
    details.push(`exit=${code}`);
  else if (
    typeof code === "string" &&
    [
      "ENOENT",
      "EACCES",
      "EPERM",
      "ECONNRESET",
      "ECONNREFUSED",
      "ENOTFOUND",
      "ETIMEDOUT",
      "EPIPE",
      "ENOBUFS",
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    ].includes(code)
  )
    details.push(`code=${code}`);
  if (
    typeof signal === "string" &&
    ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGABRT"].includes(signal)
  )
    details.push(`signal=${signal}`);
  const http =
    typeof stderr === "string"
      ? /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)[\s:=]+([45]\d{2})\b/i.exec(stderr)?.[1]
      : undefined;
  if (http) details.push(`http=${http}`);

  return details.join(", ") || "details unavailable";
}

const publisherTimeoutMs = 120_000;

// Delegate authentication and pagination to the existing CLI tools; honor the lookup deadline.
export type RunCommand = (command: string, args: string[], signal: AbortSignal) => Promise<string>;

const runCommand: RunCommand = async (command, args, signal) => {
  const result = promisify(execFile)(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    signal,
    killSignal: "SIGKILL",
  });
  // execFile's AbortSignal path can still send SIGTERM despite killSignal above.
  const stop = () => {
    result.child.kill("SIGKILL");
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    result.child.stdin?.end();
    return (await result).stdout;
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

const tagsQuery = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/tags/", first: 100, after: $endCursor) {
      nodes { name target {
        ... on Commit { committedDate }
        ... on Tag { tagger { date } }
      } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface TagPage {
  data: {
    repository: {
      refs: {
        nodes: Array<{
          name: string;
          target: { committedDate?: string; tagger?: { date?: string } };
        }>;
        pageInfo: { hasNextPage: boolean };
      };
    };
  };
}

interface GitHubRelease {
  tag_name: string;
  published_at: string | null;
  prerelease: boolean;
}

interface HelmIndex {
  entries: Record<string, Array<{ version: string; created?: string }>>;
}

/**
 * Read Docker tags with crane, GitHub data with gh api, and public Helm indexes over HTTPS.
 * Requires complete pagination and retains raw publisher tags and release metadata.
 * Failures retain only allowlisted context, never raw command output or response bodies.
 */
export function createPublisherSources(run: RunCommand = runCommand): VersionSources {
  const helmIndexes = new Map<string, Promise<HelmIndex>>();
  return {
    async readPreset(preset) {
      const match = /^github>([^/]+\/[^/]+)\/\/([^#]+)(?:#(.+))?$/.exec(preset);
      if (!match) throw new Error(`Unsupported selection preset: ${preset}`);

      const [, repo, file, ref] = match;
      const signal = AbortSignal.timeout(publisherTimeoutMs);
      try {
        const endpoint = `repos/${repo}/contents/${file}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`;
        return Buffer.from(
          await run("gh", ["api", endpoint, "--jq", ".content"], signal),
          "base64",
        ).toString("utf8");
      } catch (error) {
        throw new VersionSourceError(
          `Cannot read selection preset: ${preset}`,
          signal.aborted ? `timeout=${publisherTimeoutMs}ms` : safeFailureDetails(error),
        );
      }
    },

    async lookup(dependency) {
      const signal = AbortSignal.timeout(publisherTimeoutMs);
      try {
        if (dependency.datasource === "docker") {
          // TODO: Revisit `uds zarf tools registry ls` once bundled Zarf requests bounded
          // tag-list pages to avoid ORAS's 4 MiB metadata-response limit.
          const tags = await run("crane", ["ls", dependency.packageName], signal);
          return tags
            .split(/\r?\n/)
            .filter(Boolean)
            .map(tag => ({ tag, eligible: true }));
        }

        if (dependency.datasource === "helm") {
          if (!dependency.registryUrl) throw new Error("Missing Helm repository URL");
          const repository = dependency.registryUrl.replace(/\/+$/, "");
          if (!helmIndexes.has(repository)) {
            helmIndexes.set(
              repository,
              (async () => {
                try {
                  const response = await fetch(`${repository}/index.yaml`, { signal });
                  if (!response.ok)
                    throw new VersionSourceError(
                      "Cannot read Helm index",
                      `http=${response.status}`,
                    );
                  const index = yaml.parse(await response.text());
                  if (
                    index?.apiVersion !== "v1" ||
                    !index.entries ||
                    typeof index.entries !== "object" ||
                    Array.isArray(index.entries)
                  )
                    throw new Error("Invalid Helm index");
                  return index as HelmIndex;
                } catch (error) {
                  // Cache safe failure metadata with the index, including its original deadline.
                  throw new VersionSourceError(
                    "Cannot read Helm index",
                    signal.aborted ? `timeout=${publisherTimeoutMs}ms` : safeFailureDetails(error),
                  );
                }
              })(),
            );
          }
          const index = await helmIndexes.get(repository)!;
          const entries = index.entries[dependency.packageName];
          if (!Array.isArray(entries)) throw new Error("Missing Helm chart entries");
          return entries.map(entry => {
            if (
              typeof entry.version !== "string" ||
              !entry.version ||
              (entry.created !== undefined &&
                (typeof entry.created !== "string" || !Number.isFinite(Date.parse(entry.created))))
            )
              throw new Error("Invalid Helm release metadata");
            return {
              tag: entry.version,
              eligible: true,
              ...(entry.created ? { releaseTimestamp: entry.created } : {}),
            };
          });
        }

        const [owner, name, extra] = dependency.packageName.split("/");
        if (!owner || !name || extra) throw new Error("Invalid GitHub package identity");

        const pages: TagPage[] = JSON.parse(
          await run(
            "gh",
            [
              "api",
              "graphql",
              "--paginate",
              "--slurp",
              "-f",
              `owner=${owner}`,
              "-f",
              `name=${name}`,
              "-f",
              `query=${tagsQuery}`,
            ],
            signal,
          ),
        );
        if (
          !Array.isArray(pages) ||
          !pages.length ||
          pages[pages.length - 1].data.repository.refs.pageInfo.hasNextPage !== false
        )
          throw new Error("Incomplete GitHub tag pagination");

        const tags: PublisherRelease[] = pages.flatMap(page =>
          page.data.repository.refs.nodes.map(node => {
            if (typeof node.name !== "string") throw new Error("Invalid GitHub tag data");
            return {
              tag: node.name,
              eligible: true,
              releaseTimestamp: node.target.committedDate ?? node.target.tagger?.date,
            };
          }),
        );

        // Project each page before buffering: release notes/assets can be large.
        const output = await run(
          "gh",
          [
            "api",
            `repos/${owner}/${name}/releases?per_page=100`,
            "--paginate",
            "--jq",
            "map({tag_name, published_at, prerelease}) | @json",
          ],
          signal,
        );
        const releases = output
          .split(/\r?\n/)
          .filter(Boolean)
          .flatMap((line): GitHubRelease[] => JSON.parse(line));
        const metadata = new Map(releases.map(release => [release.tag_name, release]));

        return tags.map(tag => {
          const release = metadata.get(tag.tag);
          if (!release) return tag;

          if (release.published_at && !Number.isFinite(Date.parse(release.published_at)))
            throw new Error("Invalid GitHub publication date");

          return {
            ...tag,
            isPrerelease: release.prerelease,
            releaseTimestamp:
              release.published_at &&
              (!tag.releaseTimestamp ||
                Date.parse(release.published_at) > Date.parse(tag.releaseTimestamp))
                ? release.published_at
                : tag.releaseTimestamp,
          };
        });
      } catch (error) {
        // Never include CLI output or response bodies, which may contain credentials.
        throw new VersionSourceError(
          `Publisher lookup failed: ${publisherKey(dependency)}`,
          signal.aborted ? `timeout=${publisherTimeoutMs}ms` : safeFailureDetails(error),
        );
      }
    },
  };
}
