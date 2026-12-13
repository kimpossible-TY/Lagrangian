import { createOutlineList } from "../../reader-common/chrome/outline-list.js";
import { setLanguage } from "../../ui/language.js";

export function createOutline(article, outline, readManifest) {
  const location = createOutlineList(outline, setLanguage);

  function updateLocation() {
    let current = null;
    let readingSection = null;
    const readingLine = 120;
    for (const section of article.querySelectorAll("[data-reader-section]")) {
      const rect = section.getBoundingClientRect();
      if (!rect.height) continue;
      readingSection ??= section.dataset.readerSection;
      if (rect.top <= readingLine) readingSection = section.dataset.readerSection;
      else break;
    }
    // A long passage can outlive its heading in the mounted reading window.
    // Use the complete outline for earlier sections, and geometry only within
    // the current section so a following heading cannot claim its preceding text.
    const sectionOrder = new Map(
      readManifest()?.sections.map((section, index) => [section.id, index]),
    );
    const readingIndex = sectionOrder.get(readingSection);
    for (const heading of readManifest()?.outline ?? []) {
      const index = sectionOrder.get(heading.section);
      if (index < readingIndex) current = heading.id;
      else if (index === readingIndex) {
        const rect = article.querySelector(`#${CSS.escape(heading.id)}`)?.getBoundingClientRect();
        if (rect?.height && rect.top <= readingLine) current = heading.id;
      } else break;
    }
    location.reveal(current);
  }

  return { index: location.index, updateLocation };
}
