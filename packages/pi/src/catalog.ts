import { existsSync } from 'node:fs';
import { opendir, realpath, stat } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { PierError, type NativeSession } from '@ai-pier/core';
import { canonicalPiPath } from './config.ts';
import { readPiHeader } from './jsonl.ts';
import { PiLocatorStore, publicPiId } from './locator.ts';

export interface PiSessionRecord extends NativeSession {
  rawId: string;
  file: string;
}
export interface PiCatalogOptions {
  sessionDir: string;
  stateDir?: string;
  maxFiles?: number;
  maxDirectories?: number;
}
export type PiIssueReporter = (error: PierError) => void;

function catalogIssue(path: string, error: unknown): PierError {
  if (error instanceof PierError) return error;
  return new PierError(
    'pi_catalog_incomplete',
    `Unable to inspect ${path}: ${error instanceof Error ? error.message : String(error)}`,
    503,
  );
}

export class PiCatalog {
  readonly sessionDir: string;
  private readonly store: PiLocatorStore;
  private readonly maxFiles: number;
  private readonly maxDirectories: number;
  private operation: Promise<void> = Promise.resolve();

  constructor(options: PiCatalogOptions) {
    this.sessionDir = canonicalPiPath(options.sessionDir);
    this.store = new PiLocatorStore(this.sessionDir, options.stateDir);
    this.maxFiles = options.maxFiles ?? 10_000;
    this.maxDirectories = options.maxDirectories ?? 2_000;
    for (const limit of [this.maxFiles, this.maxDirectories])
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new PierError('pi_invalid_options', 'Catalog bounds must be positive integers');
  }

  private async files(reportIssue?: PiIssueReporter): Promise<string[]> {
    const report = (path: string, error: unknown) => {
      const issue = catalogIssue(path, error);
      if (!reportIssue) throw issue;
      reportIssue(issue);
    };
    const files: string[] = [];
    const directories: string[] = [this.sessionDir];
    let directoryCount = 0;
    let entriesCount = 0;
    for (let index = 0; index < directories.length; index++) {
      const directory = directories[index];
      try {
        const entries = await opendir(directory);
        for await (const entry of entries) {
          const path = join(directory, entry.name);
          if (++entriesCount > this.maxFiles * 4 + this.maxDirectories * 2) {
            report(
              path,
              new PierError('pi_catalog_limit', 'Session scan entry bound exceeded', 413),
            );
            return files;
          }
          if (entry.isSymbolicLink()) {
            report(
              path,
              new PierError('pi_catalog_incomplete', `Unsupported symlink: ${path}`, 422),
            );
          } else if (entry.isDirectory() && index === 0) {
            if (++directoryCount > this.maxDirectories) {
              report(
                path,
                new PierError('pi_catalog_limit', 'Session directory scan bound exceeded', 413),
              );
              return files;
            }
            directories.push(path);
          } else if (entry.isDirectory()) {
            report(
              path,
              new PierError(
                'pi_catalog_incomplete',
                `Unexpected nested session directory: ${path}`,
                422,
              ),
            );
          } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            if (files.length >= this.maxFiles) {
              report(
                path,
                new PierError('pi_catalog_limit', 'Session file scan bound exceeded', 413),
              );
              return files;
            }
            files.push(path);
          }
        }
      } catch (error) {
        // A never-created session root is an empty native catalog, not a partial one.
        if (
          index === 0 &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT' &&
          !existsSync(directory)
        )
          continue;
        report(directory, error);
      }
    }
    return files.sort();
  }

  private async scan(reportIssue?: PiIssueReporter): Promise<PiSessionRecord[]> {
    const records = new Map<string, PiSessionRecord>();
    const blocked = new Set<string>();
    const identities = new Map<string, { path: string; nativeId: string }>();
    const report = (path: string, error: unknown) => {
      const issue = catalogIssue(path, error);
      if (!reportIssue) throw issue;
      reportIssue(issue);
    };
    for (const path of await this.files(reportIssue)) {
      try {
        const file = await realpath(path);
        const scope = relative(this.sessionDir, file);
        if (scope === '..' || scope.startsWith('..' + sep) || isAbsolute(scope))
          throw new PierError(
            'pi_session_outside_root',
            `Session is outside selected storage: ${file}`,
            403,
          );
        const { header, title, updatedAt } = await readPiHeader(file);
        const nativeId = publicPiId(header.id);
        const identity = await stat(file);
        const key = `${identity.dev}:${identity.ino}`;
        const previousFile = identities.get(key);
        if (previousFile && previousFile.path !== path) {
          records.delete(previousFile.nativeId);
          records.delete(nativeId);
          blocked.add(previousFile.nativeId);
          blocked.add(nativeId);
          throw new PierError(
            'pi_session_conflict',
            `Duplicate physical session file: ${previousFile.path}, ${path}`,
            409,
          );
        }
        identities.set(key, { path, nativeId });
        const previous = records.get(nativeId);
        if (blocked.has(nativeId) || previous) {
          records.delete(nativeId);
          blocked.add(nativeId);
          throw new PierError(
            'pi_session_conflict',
            `Duplicate session ID ${header.id}: ${previous?.file ?? 'another file'}, ${file}`,
            409,
          );
        }
        records.set(nativeId, {
          nativeId,
          rawId: header.id,
          file,
          cwd: header.cwd,
          title,
          updatedAt,
        });
      } catch (error) {
        report(path, error);
      }
    }
    for (const record of records.values()) {
      const previous = this.store.known.get(record.nativeId);
      if (previous && previous.file !== record.file && existsSync(previous.file)) {
        records.delete(record.nativeId);
        report(
          record.file,
          new PierError(
            'pi_session_conflict',
            `Session locator already names ${previous.file}`,
            409,
          ),
        );
      } else {
        try {
          this.store.register(record.rawId, record.file);
        } catch (error) {
          records.delete(record.nativeId);
          report(record.file, error);
        }
      }
    }
    return [...records.values()];
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation);
    // Reset only queue scheduling; the original rejecting result is returned to its caller.
    this.operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  list(reportIssue?: PiIssueReporter): Promise<PiSessionRecord[]> {
    return this.serialize(() => this.scan(reportIssue));
  }

  /** Re-scan authoritative headers on direct lookup, including after a daemon restart. */
  resolve(nativeId: string): Promise<PiSessionRecord> {
    return this.serialize(async () => {
      const records = await this.scan();
      const record = records.find((candidate) => candidate.nativeId === nativeId);
      if (!record)
        throw new PierError('pi_session_not_found', `Pi session not found: ${nativeId}`, 404);
      return record;
    });
  }

  register(file: string): Promise<PiSessionRecord> {
    return this.serialize(async () => {
      const canonical = await realpath(file);
      const records = await this.scan();
      const record = records.find((candidate) => candidate.file === canonical);
      if (!record)
        throw new PierError(
          'pi_session_not_found',
          `Pi session was not discovered: ${canonical}`,
          404,
        );
      return record;
    });
  }

  nativeSessionRef(nativeId: string) {
    return this.store.nativeSessionRef(nativeId);
  }

  close(): void {
    this.store.close();
  }
}
