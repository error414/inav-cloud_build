// The rules of compile tags, shared by the API, the client and the admin UI:
//   selection.ts  what a selection of tags means (offered, required, group rules)
//   target.ts     a release as one target sees it, and the defines a selection is compiled with
//   validate.ts   checks of a whole release before it is saved
//   value.ts      tags that carry a number (-D<KEY>=<number>)

export * from './selection.js';
export * from './target.js';
export * from './validate.js';
export * from './value.js';
