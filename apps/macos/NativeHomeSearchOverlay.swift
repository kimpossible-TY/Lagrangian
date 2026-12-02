import AppKit

/// Extracts prose-only passages from Typst source files, skipping `#let`/`#set`/`#show`/
/// `#import`/`#include` directives, comments, raw code blocks, and function call names.
enum NativeTypstProseScanner {
  struct Passage: Equatable {
    let sectionTitle: String?
    let text: String
  }

  private static let directivePrefixes = [
    "#let ", "#set ", "#show ", "#import ", "#include ", "#context ",
    "#let\t", "#set\t", "#show\t", "#import\t", "#include\t",
  ]

  static func extractProse(from source: String) -> [Passage] {
    let cleaned = stripBlockCommentsAndCodeBlocks(source)
    var passages: [Passage] = []
    var currentSection: String?
    var buffer: [String] = []

    func flush() {
      let joined = buffer.joined(separator: " ")
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
      buffer.removeAll()
      if joined.count >= 2 {
        passages.append(Passage(sectionTitle: currentSection, text: joined))
      }
    }

    for rawLine in cleaned.components(separatedBy: .newlines) {
      let withoutComment = stripLineComment(rawLine)
      let trimmed = withoutComment.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty {
        flush()
        continue
      }
      if let heading = parseHeading(trimmed) {
        flush()
        currentSection = heading
        passages.append(Passage(sectionTitle: heading, text: heading))
        continue
      }
      if isDirectiveLine(trimmed) {
        flush()
        continue
      }
      let prose = sanitizeInlineTypst(trimmed)
      if !prose.isEmpty {
        buffer.append(prose)
      }
    }
    flush()
    return passages
  }

  static func projectSignature(root: String, entry: String, maxFiles: Int = 40) -> String {
    let fm = FileManager.default
    let rootURL = URL(fileURLWithPath: root, isDirectory: true)
    var parts: [String] = [root, entry]
    var count = 0
    func collect(_ dir: URL, depth: Int) {
      guard depth <= 3, count < maxFiles else { return }
      guard let entries = try? fm.contentsOfDirectory(
        at: dir,
        includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey, .contentModificationDateKey, .fileSizeKey]
      ) else { return }
      for item in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
        guard count < maxFiles else { return }
        guard let values = try? item.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey, .contentModificationDateKey, .fileSizeKey]),
              values.isHidden != true, values.isSymbolicLink != true else { continue }
        if values.isDirectory == true {
          collect(item, depth: depth + 1)
        } else if values.isRegularFile == true && item.pathExtension == "typ" {
          count += 1
          let mtime = values.contentModificationDate?.timeIntervalSince1970 ?? 0
          let size = values.fileSize ?? 0
          parts.append("\(item.path)|\(mtime)|\(size)")
        }
      }
    }
    collect(rootURL, depth: 0)
    return parts.joined(separator: "\n")
  }

  static func scanProject(root: String, maxFiles: Int = 40, maxBytesPerFile: Int = 256 * 1024) -> [Passage] {
    let fm = FileManager.default
    let rootURL = URL(fileURLWithPath: root, isDirectory: true)
    var files: [URL] = []
    func collect(_ dir: URL, depth: Int) {
      guard depth <= 3, files.count < maxFiles else { return }
      guard let entries = try? fm.contentsOfDirectory(
        at: dir,
        includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey]
      ) else { return }
      for entry in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
        guard files.count < maxFiles else { return }
        guard let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey]),
              values.isHidden != true, values.isSymbolicLink != true else { continue }
        if values.isDirectory == true {
          collect(entry, depth: depth + 1)
        } else if values.isRegularFile == true && entry.pathExtension == "typ" {
          files.append(entry)
        }
      }
    }
    collect(rootURL, depth: 0)
    var result: [Passage] = []
    for file in files {
      guard let data = try? Data(contentsOf: file), data.count <= maxBytesPerFile,
            let text = String(data: data, encoding: .utf8) else { continue }
      result.append(contentsOf: extractProse(from: text))
    }
    return result
  }

  private static func stripBlockCommentsAndCodeBlocks(_ input: String) -> String {
    var output = ""
    output.reserveCapacity(input.count)
    let chars = Array(input)
    var i = 0
    while i < chars.count {
      // Block comment /* ... */
      if i + 1 < chars.count && chars[i] == "/" && chars[i + 1] == "*" {
        i += 2
        var depth = 1
        while i < chars.count && depth > 0 {
          if i + 1 < chars.count && chars[i] == "/" && chars[i + 1] == "*" {
            depth += 1; i += 2
          } else if i + 1 < chars.count && chars[i] == "*" && chars[i + 1] == "/" {
            depth -= 1; i += 2
          } else {
            if chars[i] == "\n" { output.append("\n") }
            i += 1
          }
        }
        continue
      }
      // Fenced raw code block ```...```
      if i + 2 < chars.count && chars[i] == "`" && chars[i + 1] == "`" && chars[i + 2] == "`" {
        i += 3
        while i < chars.count {
          if i + 2 < chars.count && chars[i] == "`" && chars[i + 1] == "`" && chars[i + 2] == "`" {
            i += 3; break
          }
          if chars[i] == "\n" { output.append("\n") }
          i += 1
        }
        continue
      }
      // Inline raw backtick `...`
      if chars[i] == "`" {
        i += 1
        while i < chars.count && chars[i] != "`" && chars[i] != "\n" { i += 1 }
        if i < chars.count && chars[i] == "`" { i += 1 }
        continue
      }
      output.append(chars[i])
      i += 1
    }
    return output
  }

  private static func stripLineComment(_ line: String) -> String {
    guard let range = line.range(of: "//") else { return line }
    // Keep URLs like https://
    if range.lowerBound > line.startIndex {
      let prev = line.index(before: range.lowerBound)
      if line[prev] == ":" { return line }
    }
    return String(line[..<range.lowerBound])
  }

  private static func parseHeading(_ trimmed: String) -> String? {
    var count = 0
    for ch in trimmed {
      if ch == "=" { count += 1 } else { break }
    }
    guard count > 0 && count <= 6 else { return nil }
    let idx = trimmed.index(trimmed.startIndex, offsetBy: count)
    guard idx < trimmed.endIndex && trimmed[idx] == " " else { return nil }
    var text = String(trimmed[idx...]).trimmingCharacters(in: .whitespaces)
    // Strip trailing <label>
    text = text.replacingOccurrences(of: "\\s*<[A-Za-z0-9_:\\-\\.]+>\\s*$", with: "", options: .regularExpression)
    return text.isEmpty ? nil : text
  }

  private static func isDirectiveLine(_ trimmed: String) -> Bool {
    let lower = trimmed.lowercased()
    for prefix in directivePrefixes where lower.hasPrefix(prefix) {
      return true
    }
    return lower == "#let" || lower == "#set" || lower == "#show" || lower == "#import" || lower == "#include"
  }

  private static func sanitizeInlineTypst(_ line: String) -> String {
    // Strip Typst function invocations `#ident` (and optional `(args)` when no content) while keeping prose.
    var s = line.replacingOccurrences(
      of: "#[A-Za-z_][A-Za-z0-9_\\-\\.]*\\([^()]*\\)",
      with: " ",
      options: .regularExpression
    )
    s = s.replacingOccurrences(
      of: "#[A-Za-z_][A-Za-z0-9_\\-\\.]+",
      with: " ",
      options: .regularExpression
    )
    // Strip label definitions <...> and @refs
    s = s.replacingOccurrences(of: "<[A-Za-z0-9_:\\-\\.]+>", with: " ", options: .regularExpression)
    s = s.replacingOccurrences(of: "@[A-Za-z0-9_:\\-\\.]+", with: " ", options: .regularExpression)
    // Remove markup brackets/emphasis symbols while keeping words
    s = s.replacingOccurrences(of: "[\\[\\]\\{\\}\\*\\_]", with: " ", options: .regularExpression)
    return s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
  }
}

struct NativeHomeSearchResult: Equatable {
  enum Kind: Equatable { case title, body }
  let profile: Profile
  let kind: Kind
  let sectionTitle: String?
  let snippet: String
}

/// Fast title + prose-only Typst search overlay (`⌘K` / `⌘F` / Search button).
final class NativeHomeSearchOverlayView: NSView, NSTextFieldDelegate {
  enum Filter: Int, CaseIterable {
    case all = 0
    case titleOnly = 1
    case bodyOnly = 2

    var title: String {
      switch self {
      case .all: return "전체"
      case .titleOnly: return "제목 일치"
      case .bodyOnly: return "본문 일치"
      }
    }
  }

  let searchField = NSTextField()
  private let card = NSView()
  private let loupeView = NSImageView()
  private let escBadge = NSTextField(labelWithString: "ESC")
  private let filterStack = NSStackView()
  private var filterButtons: [NativeDesignButton] = []
  private let scrollView = NSScrollView()
  private let resultsContainer = FlippedOverlayContentView()
  private let emptyLabel = NSTextField(labelWithString: "")

  private struct CachedProseEntry {
    let signature: String
    let passages: [NativeTypstProseScanner.Passage]
  }

  private(set) var isOpen = false
  private(set) var filter: Filter = .all
  private(set) var results: [NativeHomeSearchResult] = []
  private var selectedIndex: Int = 0
  private var profiles: [Profile] = []
  private var proseCache: [String: CachedProseEntry] = [:]
  private var activeScanSignatures: [String: String] = [:]
  private var activeScanGenerations: [String: UInt64] = [:]
  private var scanGeneration: UInt64 = 0
  private let scanQueue = DispatchQueue(label: "lagrangian.home.search.scan", qos: .userInitiated)
  private var rowViews: [SearchResultRowView] = []
  private var observation: NativeDesignObservation?

  var preferencesOverride: NativeAppDesign.Preferences? { didSet { refreshAppearance() } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  var onSelectProfile: ((Profile) -> Void)?
  var onClose: (() -> Void)?
  var onQueryChanged: ((String) -> Void)?

  var query: String { searchField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) }
  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    identifier = .init("home.searchOverlay")
    isHidden = true
    wantsLayer = true

    card.wantsLayer = true
    card.identifier = .init("home.searchOverlay.card")
    addSubview(card)

    loupeView.imageScaling = .scaleProportionallyDown
    card.addSubview(loupeView)

    searchField.identifier = .init("home.searchOverlay.field")
    searchField.isBordered = false
    searchField.isBezeled = false
    searchField.drawsBackground = false
    searchField.focusRingType = .none
    searchField.font = .systemFont(ofSize: 15, weight: .regular)
    searchField.placeholderString = "문서 제목 또는 본문 검색…"
    searchField.setAccessibilityLabel("문서 제목 또는 본문 검색")
    searchField.delegate = self
    card.addSubview(searchField)

    escBadge.font = .monospacedSystemFont(ofSize: 10, weight: .medium)
    escBadge.alignment = .center
    escBadge.wantsLayer = true
    card.addSubview(escBadge)

    filterStack.orientation = .horizontal
    filterStack.spacing = 6
    filterStack.alignment = .centerY
    for mode in Filter.allCases {
      let btn = NativeDesignButton(title: mode.title, target: self, action: #selector(selectFilter(_:)))
      btn.tag = mode.rawValue
      btn.identifier = .init("home.searchOverlay.filter.\(mode.rawValue)")
      btn.font = .systemFont(ofSize: 11.5, weight: .medium)
      filterButtons.append(btn)
      filterStack.addArrangedSubview(btn)
    }
    card.addSubview(filterStack)

    scrollView.hasVerticalScroller = true
    scrollView.autohidesScrollers = true
    scrollView.drawsBackground = false
    scrollView.documentView = resultsContainer
    card.addSubview(scrollView)

    emptyLabel.font = NativeAppDesign.Typography.font(.caption)
    emptyLabel.alignment = .center
    emptyLabel.isHidden = true
    card.addSubview(emptyLabel)

    observation = NativeDesignObservation(view: self, onChange: { [weak self] in self?.refreshAppearance() })
    refreshAppearance()
  }

  required init?(coder: NSCoder) { nil }

  func open(profiles: [Profile], initialQuery: String? = nil) {
    self.profiles = profiles
    pruneRemovedProfiles()
    if let initialQuery { searchField.stringValue = initialQuery }
    isOpen = true
    isHidden = false
    selectedIndex = 0
    recomputeResults()
    warmProseCacheIfNeeded()
    needsLayout = true
    window?.makeFirstResponder(searchField)
    searchField.selectText(nil)
  }

  func close() {
    guard isOpen else { return }
    isOpen = false
    isHidden = true
    onClose?()
  }

  func clearQuery() {
    searchField.stringValue = ""
    selectedIndex = 0
    recomputeResults()
    onQueryChanged?("")
  }

  func updateProfiles(_ profiles: [Profile]) {
    self.profiles = profiles
    pruneRemovedProfiles()
    if isOpen {
      recomputeResults()
      warmProseCacheIfNeeded()
    }
  }

  private func pruneRemovedProfiles() {
    let validIDs = Set(profiles.map(\.id))
    for id in proseCache.keys where !validIDs.contains(id) {
      proseCache.removeValue(forKey: id)
      activeScanSignatures.removeValue(forKey: id)
      activeScanGenerations.removeValue(forKey: id)
    }
  }

  private func warmProseCacheIfNeeded() {
    for profile in profiles {
      let signature = NativeTypstProseScanner.projectSignature(root: profile.root, entry: profile.entry)
      if proseCache[profile.id]?.signature == signature { continue }
      if proseCache[profile.id] != nil {
        proseCache.removeValue(forKey: profile.id)
      }
      if activeScanSignatures[profile.id] == signature { continue }
      scanGeneration &+= 1
      let generation = scanGeneration
      let id = profile.id
      let root = profile.root
      activeScanSignatures[id] = signature
      activeScanGenerations[id] = generation
      scanQueue.async { [weak self] in
        let passages = NativeTypstProseScanner.scanProject(root: root)
        DispatchQueue.main.async {
          guard let self else { return }
          guard self.activeScanGenerations[id] == generation, self.activeScanSignatures[id] == signature else { return }
          self.activeScanGenerations.removeValue(forKey: id)
          self.activeScanSignatures.removeValue(forKey: id)
          self.proseCache[id] = CachedProseEntry(signature: signature, passages: passages)
          if self.isOpen && !self.query.isEmpty {
            self.recomputeResults()
          }
        }
      }
    }
  }

  func recomputeResults() {
    let q = query
    var matched: [NativeHomeSearchResult] = []
    if q.isEmpty {
      for profile in profiles {
        matched.append(NativeHomeSearchResult(profile: profile, kind: .title, sectionTitle: nil, snippet: profile.displayName))
      }
    } else {
      for profile in profiles {
        if filter != .bodyOnly && profile.displayName.localizedCaseInsensitiveContains(q) {
          matched.append(NativeHomeSearchResult(profile: profile, kind: .title, sectionTitle: nil, snippet: profile.displayName))
        }
        if filter != .titleOnly, let passages = proseCache[profile.id]?.passages {
          var bodyCount = 0
          for passage in passages {
            guard bodyCount < 4 else { break }
            if passage.text.localizedCaseInsensitiveContains(q) {
              matched.append(NativeHomeSearchResult(
                profile: profile,
                kind: .body,
                sectionTitle: passage.sectionTitle,
                snippet: Self.excerpt(passage.text, around: q)
              ))
              bodyCount += 1
            }
          }
        }
      }
    }
    results = matched
    if selectedIndex >= results.count { selectedIndex = max(0, results.count - 1) }
    rebuildRows()
  }

  private static func excerpt(_ text: String, around query: String, radius: Int = 56) -> String {
    guard let range = text.range(of: query, options: .caseInsensitive) else {
      return String(text.prefix(120))
    }
    let start = text.index(range.lowerBound, offsetBy: -radius, limitedBy: text.startIndex) ?? text.startIndex
    let end = text.index(range.upperBound, offsetBy: radius, limitedBy: text.endIndex) ?? text.endIndex
    var snippet = String(text[start..<end])
    if start > text.startIndex { snippet = "…" + snippet }
    if end < text.endIndex { snippet += "…" }
    return snippet
  }

  private func rebuildRows() {
    resultsContainer.subviews.forEach { $0.removeFromSuperview() }
    rowViews.removeAll()
    let p = NativeAppDesign.palette(preferences)
    emptyLabel.isHidden = !results.isEmpty
    if results.isEmpty {
      emptyLabel.stringValue = profiles.isEmpty ? "등록된 문서가 없습니다." : "검색 결과가 없습니다."
    }

    var y: CGFloat = 6
    let contentWidth = max(240, scrollView.contentSize.width)
    var lastProfileID: String?
    for (idx, item) in results.enumerated() {
      if lastProfileID != item.profile.id {
        lastProfileID = item.profile.id
        let header = NSTextField(labelWithString: item.profile.displayName)
        header.font = .systemFont(ofSize: 11, weight: .semibold)
        header.textColor = p.secondaryInk
        header.frame = NSRect(x: 16, y: y + 4, width: contentWidth - 32, height: 16)
        resultsContainer.addSubview(header)
        y += 22
      }
      let row = SearchResultRowView(result: item, query: query, preferences: preferences)
      row.isSelected = idx == selectedIndex
      row.frame = NSRect(x: 8, y: y, width: contentWidth - 16, height: item.kind == .body ? 46 : 34)
      row.onClick = { [weak self] in
        self?.activateResult(at: idx)
      }
      resultsContainer.addSubview(row)
      rowViews.append(row)
      y += row.frame.height + 2
    }
    resultsContainer.frame = NSRect(x: 0, y: 0, width: contentWidth, height: max(scrollView.contentSize.height, y + 8))
  }

  private func activateResult(at index: Int) {
    guard index >= 0 && index < results.count else { return }
    let profile = results[index].profile
    close()
    onSelectProfile?(profile)
  }

  @objc private func selectFilter(_ sender: NSButton) {
    filter = Filter(rawValue: sender.tag) ?? .all
    selectedIndex = 0
    refreshAppearance()
    recomputeResults()
  }

  func controlTextDidChange(_ obj: Notification) {
    selectedIndex = 0
    recomputeResults()
    onQueryChanged?(query)
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
    if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
      if !query.isEmpty {
        clearQuery()
      } else {
        close()
      }
      return true
    }
    if commandSelector == #selector(NSResponder.moveDown(_:)) {
      if !results.isEmpty {
        selectedIndex = min(results.count - 1, selectedIndex + 1)
        updateSelectionHighlight()
      }
      return true
    }
    if commandSelector == #selector(NSResponder.moveUp(_:)) {
      if !results.isEmpty {
        selectedIndex = max(0, selectedIndex - 1)
        updateSelectionHighlight()
      }
      return true
    }
    if commandSelector == #selector(NSResponder.insertNewline(_:)) {
      activateResult(at: selectedIndex)
      return true
    }
    return false
  }

  private func updateSelectionHighlight() {
    for (idx, row) in rowViews.enumerated() {
      row.isSelected = idx == selectedIndex
      if idx == selectedIndex { row.scrollToVisible(row.bounds) }
    }
  }

  override func mouseDown(with event: NSEvent) {
    let point = convert(event.locationInWindow, from: nil)
    if !card.frame.contains(point) {
      close()
    }
  }

  override func layout() {
    super.layout()
    let cardWidth = min(560, max(320, bounds.width - 48))
    let cardHeight = min(440, max(240, bounds.height - 96))
    card.frame = NSRect(x: (bounds.width - cardWidth) / 2, y: max(48, (bounds.height - cardHeight) * 0.24),
                        width: cardWidth, height: cardHeight)
    loupeView.frame = NSRect(x: 16, y: 15, width: 18, height: 18)
    escBadge.frame = NSRect(x: cardWidth - 48, y: 15, width: 34, height: 18)
    searchField.frame = NSRect(x: 42, y: 12, width: max(80, cardWidth - 100), height: 24)
    filterStack.frame = NSRect(x: 14, y: 48, width: cardWidth - 28, height: 28)
    scrollView.frame = NSRect(x: 0, y: 84, width: cardWidth, height: max(40, cardHeight - 90))
    emptyLabel.frame = NSRect(x: 20, y: 140, width: cardWidth - 40, height: 22)
    rebuildRows()
  }

  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(preferences)
    p.scrim.setFill()
    bounds.fill()
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    refreshAppearance()
  }

  private func refreshAppearance() {
    let p = NativeAppDesign.palette(preferences)
    loupeView.image = NativeBrandMark.searchLoupeImage(pointSize: 18, active: true, preferences: preferences)
    searchField.textColor = p.ink
    escBadge.textColor = p.secondaryInk
    escBadge.layer?.backgroundColor = p.track.cgColor
    escBadge.layer?.cornerRadius = 4
    emptyLabel.textColor = p.secondaryInk
    card.layer?.backgroundColor = p.panel.cgColor
    card.layer?.cornerRadius = 14
    card.layer?.borderColor = p.rule.cgColor
    card.layer?.borderWidth = 1
    card.layer?.shadowColor = NSColor.black.cgColor
    card.layer?.shadowOpacity = preferences.theme == .dark ? 0.45 : 0.16
    card.layer?.shadowRadius = 24
    card.layer?.shadowOffset = CGSize(width: 0, height: -8)
    for (idx, btn) in filterButtons.enumerated() {
      btn.designRole = idx == filter.rawValue ? .primary : .ghost
      btn.preferencesOverride = preferencesOverride
    }
    needsDisplay = true
    rebuildRows()
  }
}

private final class FlippedOverlayContentView: NSView {
  override var isFlipped: Bool { true }
}

private final class SearchResultRowView: NSView {
  let result: NativeHomeSearchResult
  let query: String
  let preferences: NativeAppDesign.Preferences
  var isSelected = false { didSet { needsDisplay = true } }
  var onClick: (() -> Void)?
  private var hovered = false
  private var tracking: NSTrackingArea?
  override var isFlipped: Bool { true }

  init(result: NativeHomeSearchResult, query: String, preferences: NativeAppDesign.Preferences) {
    self.result = result
    self.query = query
    self.preferences = preferences
    super.init(frame: .zero)
  }

  required init?(coder: NSCoder) { nil }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let tracking { removeTrackingArea(tracking) }
    let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
    addTrackingArea(area); tracking = area
  }
  override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
  override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
  override func mouseUp(with event: NSEvent) { onClick?() }

  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(preferences)
    if isSelected || hovered {
      (isSelected ? p.selection : p.hover).setFill()
      NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
    }
    let attr = NSMutableAttributedString(
      string: result.snippet,
      attributes: [
        .font: NSFont.systemFont(ofSize: 13, weight: result.kind == .title ? .medium : .regular),
        .foregroundColor: p.ink,
      ]
    )
    if !query.isEmpty {
      let ns = result.snippet as NSString
      let range = ns.range(of: query, options: .caseInsensitive)
      if range.location != NSNotFound {
        attr.addAttribute(.backgroundColor, value: p.highlight, range: range)
      }
    }
    if result.kind == .body {
      let section = result.sectionTitle.map { "§ \($0)" } ?? "본문"
      let secAttr = NSAttributedString(
        string: section,
        attributes: [.font: NSFont.systemFont(ofSize: 10.5, weight: .medium), .foregroundColor: p.accent]
      )
      secAttr.draw(in: NSRect(x: 10, y: 4, width: bounds.width - 20, height: 15))
      attr.draw(in: NSRect(x: 10, y: 21, width: bounds.width - 20, height: 20))
    } else {
      attr.draw(in: NSRect(x: 10, y: 8, width: bounds.width - 20, height: 20))
    }
  }
}
