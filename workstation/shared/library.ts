import { isPage, type Resource } from './types.ts';

/**
 * Whether a page is in its space's library: added to it, pinned for every agent, or brought in
 * from somewhere (a file, a saved link). Archived pages and pages agents keep (About …) are not.
 */
export const inLibrary = (r: Resource) =>
  isPage(r.kind) && !r.role && !r.archived && (!!r.library || !!r.pinned || !!r.source);

/** Which shelf of the library a page sits on. */
export type Shelf = 'files' | 'links' | 'pages';
export const shelfOf = (r: Resource): Shelf =>
  r.source?.type === 'link' ? 'links' : r.source ? 'files' : 'pages';
