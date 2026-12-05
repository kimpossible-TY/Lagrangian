import assert from "node:assert/strict";

// Measure painted glyphs on the fixture's real vector page. Page rectangles and
// compiler positions alone cannot detect ink crossing the toolbar edge.
export async function assertJumpVisible(page, label, pageNumber, firstLine, anchor) {
  const geometry = await page.waitForFunction(
    ({ pageNumber, firstLine, anchor }) => {
      const scroller = document.querySelector("#typst-container-main");
      const toolbar = document.querySelector(".reader-toolbar").getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const sheet = document.querySelector(`.typst-page[data-page-number="${pageNumber - 1}"]`);
      const lines = [...(sheet?.querySelectorAll(".typst-text") ?? [])];
      const glyphBounds = (line) => {
        const glyphs = [...(line?.querySelectorAll("use") ?? [])]
          .map((glyph) => glyph.getBoundingClientRect())
          .filter(({ width, height }) => width > 0 && height > 0);
        if (!glyphs.length) return;
        return {
          top: Math.min(...glyphs.map((rect) => rect.top)),
          bottom: Math.max(...glyphs.map((rect) => rect.bottom)),
        };
      };
      const heading = glyphBounds(lines[firstLine]);
      const context = glyphBounds(lines[firstLine + 1]);
      const pageBox = document.querySelector(
        `.typst-page-inner[data-page-number="${pageNumber - 1}"]`,
      );
      if (!heading || !context || !pageBox) return false;
      const rect = pageBox.getBoundingClientRect();
      return {
        heading,
        context,
        toolbarBottom: toolbar.bottom,
        toolbarHeight: toolbar.height,
        viewportBottom: viewport.bottom,
        scrollTop: scroller.scrollTop,
        maxScroll: scroller.scrollHeight - scroller.clientHeight,
        pageWidth: rect.width,
        anchorY: anchor && rect.top + (anchor.y / Number(pageBox.dataset.pageHeight)) * rect.height,
      };
    },
    { pageNumber, firstLine, anchor },
  ).then((result) => result.jsonValue());
  console.log(label, JSON.stringify(geometry));
  for (const { top, bottom } of [geometry.heading, geometry.context]) {
    assert.ok(top >= geometry.toolbarBottom + 6, `${label} must clear the live toolbar`);
    assert.ok(bottom <= geometry.viewportBottom, `${label} must fit within the scrollport`);
  }
  if (anchor) {
    assert.equal(anchor.page_no, pageNumber);
    assert.ok(
      Math.abs(geometry.anchorY - geometry.toolbarBottom - 24) <= 1,
      `${label} must place the accepted anchor at the CSS-pixel reading inset`,
    );
  }
  return geometry;
}
