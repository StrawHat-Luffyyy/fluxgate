/**
 * Updates the address without asking the server for the page again: every page is rendered
 * per request, for the CSP nonce, and nothing in it depends on these. Next keeps
 * useSearchParams in step with the native history calls.
 */
export const setSearchParams = (
  params: URLSearchParams,
  { push = false }: { push?: boolean } = {},
) => {
  const query = params.toString();
  const url = `${window.location.pathname}${query ? `?${query}` : ""}`;
  if (push) window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
};
