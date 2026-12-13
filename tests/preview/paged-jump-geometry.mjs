import assert from "node:assert/strict";

// Measure painted glyphs on the fixture's real vector page. Page rectangles and
// compiler positions alone cannot detect ink crossing the toolbar edge.
export async function assertJumpVisible(page, label, pageNumber, firstLine, anchor, clamp) {
  assert.equal(anchor?.page_no, pageNumber, `${label} must target the expected compiler page`);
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
      const anchorY = rect.top + (anchor.y / Number(pageBox.dataset.pageHeight)) * rect.height;
      return {
        heading,
        context,
        toolbarBottom: toolbar.bottom,
        toolbarHeight: toolbar.height,
        viewportBottom: viewport.bottom,
        screenBottom: window.visualViewport?.height ?? innerHeight,
        scrollTop: scroller.scrollTop,
        maxScroll: scroller.scrollHeight - scroller.clientHeight,
        pageWidth: rect.width,
        anchorY,
        requestedScroll: scroller.scrollTop + anchorY - Math.max(toolbar.bottom, viewport.top) - 24,
      };
    },
    { pageNumber, firstLine, anchor },
  ).then((result) => result.jsonValue());
  console.log(label, JSON.stringify(geometry));
  assert.ok(geometry.viewportBottom <= geometry.screenBottom + 1, "scrollport must fit on screen");
  for (const { top, bottom } of [geometry.heading, geometry.context]) {
    assert.ok(top >= geometry.toolbarBottom + 6, `${label} must clear the live toolbar`);
    assert.ok(bottom <= geometry.viewportBottom, `${label} must fit within the scrollport`);
  }
  const { requestedScroll, scrollTop, maxScroll } = geometry;
  const pixelTolerance = 1;
  if (clamp === "start") {
    assert.ok(requestedScroll < -pixelTolerance, `${label} must request travel past the start`);
    assert.equal(scrollTop, 0);
  } else if (clamp === "end") {
    assert.ok(
      requestedScroll > maxScroll + pixelTolerance,
      `${label} must request travel past the end`,
    );
    assert.equal(scrollTop, maxScroll);
  } else {
    assert.ok(
      requestedScroll > pixelTolerance && requestedScroll < maxScroll - pixelTolerance,
      `${label} must have room for the reading inset`,
    );
    assert.ok(
      Math.abs(scrollTop - requestedScroll) <= pixelTolerance,
      `${label} must place the accepted anchor at the CSS-pixel reading inset`,
    );
  }
  return geometry;
}
