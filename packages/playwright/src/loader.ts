import type { UrlPattern, NodeId } from '@frontquake/core';
import { patternSource } from '@frontquake/core/host';
import {
  type FileRecord,
  type AppConfig,
  UNKNOWN_NODE,
  type FileId,
  LOADED_ALL,
  LOAD_PATH,
} from '@frontquake/core/protocol';
import type { Request, Route, Page } from '@playwright/test';
import { setTimeout as sleep } from 'node:timers/promises';

export interface PageApp {
  /**
   * Scripts that hold only this app's code, by URL without query. They are held back until the
   * app may load, so a file that other apps need as well must not match. Add the names that a
   * development build reports for source files, such as `webpack://cart/./src/**`.
   *
   * One app can go without: it owns all other code and comes with the page. With `tabs`, one has
   * to.
   */
  readonly code?: UrlPattern | readonly UrlPattern[];
  /**
   * Waits until the app can be used, once its code has arrived. Default: until the page is quiet.
   * Timers do not fire yet and requests are not answered, so it must not wait for anything that
   * needs either.
   */
  readonly ready?: (page: Page) => Promise<unknown>;
  /**
   * Set this for an app that the page may never ask for, such as a view that not every run opens.
   * Otherwise such a run is `errored`, because `code` is probably wrong.
   */
  readonly optional?: boolean;
}

export type PageApps = Readonly<Record<NodeId, PageApp>>;

/** Resources besides scripts that a page needs before its code can run. */
const AWAITED: readonly string[] = ['document', 'stylesheet'];
const POLL_MS = 2;
const EVERYTHING = '**/*';

/** Describes the apps to the page. */
export function describeApps(apps: PageApps): readonly AppConfig[] {
  return Object.entries(apps).map(([node, { code }]) =>
    code === undefined ? { node } : { node, code: toSource(node, code) },
  );
}

/** Source of a regular expression for event types, in which `*` matches anything. */
export function describeEvents(events: readonly string[]): string {
  return `^(?:${events.map((name) => name.split('*').map(escape).join('.*')).join('|')})$`;
}

interface WaitingScript {
  /** The app that owns it, if any. */
  readonly node: NodeId | undefined;
  readonly route: Route;
}

/** A script that the coordinator decides about. */
interface HeldScript extends WaitingScript {
  /** Its position among the scripts of its app, from 1. */
  readonly position: number;
}

/** What became of the scripts of one app, if the coordinator decides about them. */
interface AppFiles {
  /** Already reported to the coordinator. */
  asked: number;
  arrived: number;
  /** URLs of scripts that are missing, and how many the app had asked for when each failed. */
  readonly failed: Map<string, number>;
}

/**
 * Decides when scripts load. Browsers fetch several at once, so their order would depend on the
 * network. Here they load one by one, in the order the page asked for them, and only when the
 * page says that it is quiet. The code of an app has to wait until the app may load.
 *
 * With `controlFiles`, the coordinator decides about each script instead. `takeAsked` tells which
 * ones the page wants, and each stays held back until `release` or `lose`.
 */
export class Loader {
  readonly #page: Page;
  readonly #apps: readonly { readonly node: NodeId; readonly code: RegExp }[];
  readonly #allowed = new Set<NodeId>();
  readonly #loaded = new Set<NodeId>();
  readonly #waiting: WaitingScript[] = [];
  readonly #pending = new Set<Request>();
  /** Scripts that the coordinator knows about. */
  readonly #held = new Map<FileId, HeldScript>();
  readonly #files = new Map<NodeId | undefined, AppFiles>();
  readonly #controlFiles: boolean;
  readonly #life: number;
  /** URLs of the scripts that the page wanted while it opened and that are still missing. */
  #opening: Set<string> | undefined;
  /** Owner of all code that no pattern matches. */
  readonly #rest: NodeId | undefined;
  #problem: string | undefined;

  constructor(page: Page, apps: readonly AppConfig[], { controlFiles = false, life = 1 } = {}) {
    this.#page = page;
    this.#controlFiles = controlFiles;
    this.#life = life;
    this.#rest = apps.find(({ code }) => code === undefined)?.node;
    this.#apps = apps.flatMap(({ node, code }) =>
      code === undefined ? [] : [{ node, code: new RegExp(code) }],
    );
  }

  /** Must be called before the page navigates. */
  async install(): Promise<void> {
    this.#page.on('request', this.#start);
    this.#page.on('requestfinished', this.#finish);
    this.#page.on('requestfailed', this.#finish);
    await this.#page.route(EVERYTHING, this.#handle);
  }

  /** Leaves the page to the loader of its next life. */
  async uninstall(): Promise<void> {
    this.#page.off('request', this.#start);
    this.#page.off('requestfinished', this.#finish);
    this.#page.off('requestfailed', this.#finish);
    await this.#page.unroute(EVERYTHING, this.#handle);
  }

  /** Lets the code of an app load from now on. */
  allow(node: NodeId): void {
    this.#allowed.add(node);
  }

  /**
   * Whether code of the app has loaded, and nothing that it may need is missing. The app that
   * comes with the page also owns files that only others need, so for it those count that the page
   * asked for while it opened.
   */
  has(node: NodeId): boolean {
    if (!this.#controlFiles) return node === this.#rest || this.#loaded.has(node);
    if (node === this.#rest) {
      if (this.#opening) return this.#opening.size === 0;
      return this.#waiting.every((script) => script.node !== undefined);
    }
    const mayNeed = [node, this.#rest];
    return (
      this.#filesOf(node).arrived > 0 &&
      mayNeed.every((owner) => this.#filesOf(owner).failed.size === 0) &&
      ![...this.#waiting, ...this.#held.values()].some((script) =>
        mayNeed.includes(script.node ?? this.#rest),
      )
    );
  }

  /** Whether the page wanted code of the app, or may not have come that far. */
  mayHaveAsked(node: NodeId): boolean {
    if (!this.#controlFiles) return this.#loaded.has(node);
    const hasFailed = [...this.#files.values()].some(({ failed }) => failed.size > 0);
    return hasFailed || this.#held.size > 0 || this.#filesOf(node).asked > 0;
  }

  /** Scripts that the page has wanted since the last call and that may load. */
  takeAsked(): FileRecord[] {
    if (!this.#controlFiles) return [];
    const asked: FileRecord[] = [];
    for (let next = this.#takeNext(); next; next = this.#takeNext()) {
      const node = next.node ?? this.#rest;
      const owner = node ?? UNKNOWN_NODE;
      // No id returns after the page was reopened.
      const prefix = this.#life === 1 ? 'f' : `${this.#life}.f`;
      const position = ++this.#filesOf(node).asked;
      const id = `${owner}/${prefix}${position}`;
      this.#held.set(id, { ...next, position });
      asked.push({ id, node: owner, url: next.route.request().url() });
    }
    this.#opening ??= new Set(
      asked.filter(({ node }) => node === this.#rest).map(({ url }) => withoutQuery(url)),
    );
    return asked;
  }

  /** Lets a script load that `takeAsked` reported, and waits until it has arrived. */
  async release(id: FileId): Promise<void> {
    const script = this.#takeHeld(id);
    const { route } = script;
    const request = route.request();
    this.#pending.add(request);
    await route.fallback();
    await this.#untilArrived();
    const response = await request.response();
    // Such as 304, if the page has asked for the same file before.
    const isFine = !request.failure() && response !== null && response.status() < 400;
    this.#settle(script, isFine);
  }

  /** Lets a script fail as if the connection was lost. */
  async lose(id: FileId): Promise<void> {
    const script = this.#takeHeld(id);
    await script.route.abort('connectionfailed');
    this.#settle(script, false);
  }

  check(): void {
    if (this.#problem !== undefined) throw new Error(this.#problem);
  }

  readonly #start = (request: Request): void => {
    if (AWAITED.includes(request.resourceType())) this.#pending.add(request);
  };

  readonly #finish = (request: Request): void => void this.#pending.delete(request);

  readonly #handle = async (route: Route): Promise<void> => {
    const request = route.request();
    if (new URL(request.url()).pathname === LOAD_PATH) {
      const status = (await this.#loadNext()) ? 200 : LOADED_ALL;
      // The page may have closed in the meantime.
      await route.fulfill({ status }).catch(() => {});
    } else if (request.resourceType() === 'script') {
      this.#waiting.push({ node: this.#ownerOf(request.url()), route });
    } else {
      // On to the routes of the test, which may serve or change the file.
      await route.fallback();
    }
  };

  /** Returns false if there was nothing to load. */
  async #loadNext(): Promise<boolean> {
    const wasBusy = this.#pending.size > 0;
    await this.#untilArrived();
    if (wasBusy) return true;
    const next = this.#controlFiles ? undefined : this.#takeNext();
    if (!next) return false;
    const { node, route } = next;
    if (node !== undefined) this.#loaded.add(node);
    this.#pending.add(route.request());
    await route.fallback();
    await this.#untilArrived();
    return true;
  }

  /** Takes the first script that may load. */
  #takeNext(): WaitingScript | undefined {
    const index = this.#waiting.findIndex(
      ({ node }) => node === undefined || this.#allowed.has(node),
    );
    return index < 0 ? undefined : this.#waiting.splice(index, 1)[0];
  }

  #takeHeld(id: FileId): HeldScript {
    const script = this.#held.get(id);
    if (!script) throw new Error(`${id} is not waiting`);
    this.#held.delete(id);
    return script;
  }

  #filesOf(node: NodeId | undefined): AppFiles {
    let files = this.#files.get(node);
    if (!files) this.#files.set(node, (files = { asked: 0, arrived: 0, failed: new Map() }));
    return files;
  }

  #settle({ node = this.#rest, route, position }: HeldScript, hasArrived: boolean): void {
    const files = this.#filesOf(node);
    const url = withoutQuery(route.request().url());
    if (!hasArrived) {
      files.failed.set(url, files.asked);
      return;
    }
    files.arrived++;
    files.failed.delete(url);
    this.#opening?.delete(url);
    // An app that asked for it after a failure got over that. After a deploy, for example, the same
    // code has another name. Files that belong to no app say nothing about who still needs them.
    if (node === this.#rest) return;
    for (const [missing, askedBefore] of files.failed) {
      if (position > askedBefore) files.failed.delete(missing);
    }
  }

  async #untilArrived(): Promise<void> {
    while (this.#pending.size > 0 && !this.#page.isClosed()) await sleep(POLL_MS);
  }

  #ownerOf(url: string): NodeId | undefined {
    const script = withoutQuery(url);
    const owners = this.#apps.filter(({ code }) => code.test(script)).map(({ node }) => node);
    if (owners.length > 1) {
      this.#problem ??= `${script} matches the code of several apps: ${owners.join(', ')}`;
    }
    return owners[0];
  }
}

function withoutQuery(url: string): string {
  return url.replace(/[?#].*/, '');
}

function toSource(node: NodeId, code: NonNullable<PageApp['code']>): string {
  const patterns = [code].flat() as readonly UrlPattern[];
  if (patterns.length === 0) throw new Error(`The code of ${node} has no patterns`);
  return patterns.map((pattern) => `(?:${patternSource(pattern)})`).join('|');
}

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
