/**
 * The few outside-agent API calls the sync makes (docs/OUTSIDE-AGENTS.md), signed in with an agent
 * seat's token. Writes are capped at 60 a minute per seat, so a 429 waits and tries again.
 */

export type Folder = { id: string; spaceId: string; title: string; parentId: string | null };
export type PageInfo = {
  id: string;
  spaceId: string;
  kind: string;
  title: string;
  visibility: 'space' | 'private';
  parentId: string | null;
  /** The name other pages link to it by; null when it has none. Older servers leave it out. */
  name?: string | null;
  /** Named fields, [name, value] in order. Older servers leave it out. */
  fields?: [string, string][];
  updatedAt: string;
};
export type Page = PageInfo & { body: string };
export type Suggested = { suggested: true; suggestionId: string };
export type Suggestion = {
  suggestionId: string;
  status: 'waiting' | 'approved' | 'declined' | string;
  pageId: string | null;
};

/**
 * Sandbox's editor saves `[[slug]]` as `\[\[slug\]\]`: it escapes square brackets so they can't
 * read as a Markdown link. Knowledge bases kept for Obsidian (like Mimir's Well) link with
 * `[[slug]]`, so a page saved in the editor would otherwise break every link in its file. Put them
 * back as they were.
 */
export const fromEditor = (body: string) =>
  body.replace(
    /\\\[\\\[((?:\\.|[^\\\n])*?)\\\]\\\]/g,
    (_, inner: string) => `[[${inner.replace(/\\([\\`*_~|])/g, '$1')}]]`,
  );
const tidy = (value: any) => {
  if (value && typeof value === 'object') {
    if (typeof value.body === 'string') value.body = fromEditor(value.body);
    if (value.page && typeof value.page.body === 'string')
      value.page.body = fromEditor(value.page.body);
  }
  return value;
};

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(status: number, data: any) {
    super(typeof data?.error === 'string' ? data.error : `Sandbox answered ${status}.`);
    this.status = status;
    this.data = data;
  }
}

export class SandboxClient {
  private base: string;
  private token: string;
  private wait: (ms: number) => Promise<void>;
  constructor(url: string, token: string, options: { wait?: (ms: number) => Promise<void> } = {}) {
    this.base = url.replace(/\/+$/, '') + '/api/v1';
    this.token = token;
    this.wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async call<T>(method: string, path: string, data?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(this.base + path, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(data === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = { error: text.slice(0, 200) };
      }
      if (res.status === 429 && attempt < 3) {
        await this.wait(61_000);
        continue;
      }
      if (!res.ok) throw new ApiError(res.status, tidy(body));
      return tidy(body) as T;
    }
  }

  me() {
    return this.call<{
      agent: { id: string; name: string };
      spaces: { id: string; name: string }[];
    }>('GET', '/me');
  }
  /** privateFolderId: the one folder of its owner's private space opened to this seat. */
  spaces() {
    return this.call<{ id: string; name: string; privateFolderId?: string }[]>('GET', '/spaces');
  }
  folders(spaceId: string) {
    return this.call<Folder[]>('GET', `/spaces/${spaceId}/folders`);
  }
  pages(spaceId: string) {
    return this.call<PageInfo[]>('GET', `/spaces/${spaceId}/pages`);
  }
  page(pageId: string) {
    return this.call<Page>('GET', `/pages/${pageId}`);
  }
  createFolder(spaceId: string, title: string, parentId: string | null) {
    return this.call<Folder>('POST', `/spaces/${spaceId}/folders`, { title, parentId });
  }
  createDoc(
    spaceId: string,
    input: {
      title: string;
      body: string;
      visibility: 'space' | 'private';
      parentId: string | null;
      name?: string;
      fields?: [string, string][];
    },
  ) {
    return this.call<Page | Suggested>('POST', `/spaces/${spaceId}/pages`, input);
  }
  /** Sends `baseUpdatedAt`: a 409 ApiError carries the page as it is now in `data.page`. */
  editPage(
    pageId: string,
    input: {
      title?: string;
      body?: string;
      parentId?: string | null;
      archived?: true;
      baseUpdatedAt?: string;
      name?: string | null;
      fields?: [string, string][];
    },
  ) {
    return this.call<Page | Suggested | { id: string; archived: true }>(
      'PATCH',
      `/pages/${pageId}`,
      input,
    );
  }
  suggestion(id: string) {
    return this.call<Suggestion>('GET', `/suggestions/${id}`);
  }
}

export const isSuggested = (value: unknown): value is Suggested =>
  !!value && typeof value === 'object' && (value as Suggested).suggested === true;
