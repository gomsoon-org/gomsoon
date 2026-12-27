import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FindBarView, FindInChat, type FindBarViewProps } from "./FindInChat";

const view = (overrides: Partial<FindBarViewProps> = {}) =>
  renderToStaticMarkup(
    <FindBarView
      query="relay"
      position={2}
      total={3}
      complete
      failed={false}
      onQueryChange={() => undefined}
      onPrevious={() => undefined}
      onNext={() => undefined}
      onRetry={() => undefined}
      onClose={() => undefined}
      {...overrides}
    />,
  );

describe("the find bar", () => {
  it("shows the query, the count and its controls", () => {
    const html = view();
    expect(html).toContain('role="search"');
    expect(html).toContain('value="relay"');
    expect(html).toContain("2 of 3");
    expect(html).not.toContain("2 of 3+");
    expect(html).toContain('aria-label="Previous match"');
    expect(html).toContain('aria-label="Next match"');
    expect(html).toContain('aria-label="Close find"');
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("Results");
  });

  it("says that the count may grow while older pages load", () => {
    expect(view({ complete: false })).toContain("2 of 3+");
    expect(view({ complete: false, position: 0, total: 0 })).toContain("Searching…");
  });

  it("disables moving when nothing matches", () => {
    const html = view({ position: 0, total: 0 });
    expect(html).toContain("No matches");
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(view({ query: "", position: 0, total: 0 })).not.toContain("No matches");
  });

  it("offers to retry when older messages could not be loaded", () => {
    const html = view({ failed: true, complete: false, position: 0, total: 0 });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry");
    expect(html).not.toContain("Searching…");
  });

  it("leads back to the results only for a search result", () => {
    expect(view({ onResults: () => undefined })).toContain("Results");
  });
});

it("renders nothing without a request or for another chat", () => {
  const props = { onResults: () => undefined, onClose: () => undefined };
  expect(renderToStaticMarkup(<FindInChat {...props} sessionId="s1" request={null} />)).toBe("");
  expect(
    renderToStaticMarkup(
      <FindInChat {...props} sessionId="s2" request={{ sessionId: "s1", query: "x", nonce: 1 }} />,
    ),
  ).toBe("");
});
