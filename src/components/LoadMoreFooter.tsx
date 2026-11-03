import { useEffect, useRef } from "react";

/**
 * Bottom of a list that loads in pages (the For Shipping tab, on both the staff page and the Smart Access mirror).
 *
 * It watches itself with an IntersectionObserver — "is the end of the list on screen?" — and asks for the next
 * page when it is, so the person just scrolls. A visible button does the same for anyone who prefers it (or whose
 * browser has no observer). The observer is re-armed after every page (`shown` changes), so a page that doesn't
 * fill the screen keeps loading until it does. A failed page stops the loop and offers a retry instead of
 * hammering the server.
 */
export default function LoadMoreFooter({
  shown,
  total,
  hasMore,
  loading,
  error,
  onLoadMore,
  noun = "orders",
}: {
  /** Rows on screen right now. */
  shown: number;
  /** Rows the current filters match in total. */
  total: number;
  hasMore: boolean;
  loading: boolean;
  error: boolean;
  onLoadMore: () => void;
  noun?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMore || loading || error || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMore();
      },
      // The table scrolls inside .sheet-body, not the window; start a little early so the next page is usually
      // there before the end is reached.
      { root: el.closest(".sheet-body"), rootMargin: "400px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, error, shown, onLoadMore]);

  return (
    <div ref={ref} className="load-more-footer" role="status">
      {error ? (
        <>
          <span>Couldn't load more {noun}.</span>
          <button type="button" className="btn" onClick={onLoadMore}>
            Retry
          </button>
        </>
      ) : hasMore ? (
        <>
          <span>{loading ? `Loading more ${noun}…` : `Showing ${shown} of ${total} ${noun} — scroll for more`}</span>
          {!loading && (
            <button type="button" className="btn" onClick={onLoadMore}>
              Load more
            </button>
          )}
        </>
      ) : (
        <span>
          All {shown} {noun} loaded
        </span>
      )}
    </div>
  );
}
