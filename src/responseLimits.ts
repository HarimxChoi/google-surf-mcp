export const SEARCH_RESPONSE_TEXT_BUDGET = 12_000;
export const RANKED_SUMMARY_MAX_CHARS = 1_200;
export const RANKED_SUMMARY_MIN_CHARS = 320;
export const MAX_PARALLEL_RESPONSE_RESULTS = 36;
export const MAX_REMAINING_URLS = 20;
// Main points of one page, when the caller sets no length.
export const PAGE_SUMMARY_CHARS = 2_000;
// After a search 76 of 88 opened results were the first or the second, so those get more of their text.
export const readPageChars = (rank: number): number => rank < 2 ? 900 : 400;
