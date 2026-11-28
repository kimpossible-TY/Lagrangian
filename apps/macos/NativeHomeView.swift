import AppKit

/// Presentation owns geometry and focus; project effects are injected by FlowApp.
final class NativeHomeView: NSView, NSSearchFieldDelegate {
  let header = NativeHomeHeader()
  let scrollView = NSScrollView()
  let library = NativeHomeColumn()
  let heading = NSTextField(labelWithString: "내 문서")
  let documentCount = NSTextField(labelWithString: "0")
  let searchField = NSSearchField()
  let documentList = NativeHomeColumn()
  let banner = NativeHomeBanner()
  let refreshButton = NativeDesignButton(title: "상태 새로고침", target: nil, action: nil)
  private(set) var cards: [String: NativeDocumentCardView] = [:]
  private(set) var visibleIDs: [String] = []
  private var profiles: [Profile] = []
  private let settingsButton: NSButton
  private var observation: NativeDesignObservation?
  private var headerLeading: NSLayoutConstraint!
  private var headerTrailing: NSLayoutConstraint!
  var preferencesOverride: NativeAppDesign.Preferences? { didSet { updateSettingsImage(); needsLayout = true } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  var announce: (NSView, String) -> Void = { element, message in
    NSAccessibility.post(element: element, notification: .announcementRequested,
      userInfo: [.announcement: message, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
  }
  var onSearch: (() -> Void)?
  var onOpen: ((Profile) -> Void)?
  var menuForProfile: ((Profile) -> NSMenu)?
  var query: String { searchField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) }
  override var isFlipped: Bool { true }
  init(brandMark: NativeBrandMarkView, add: NSButton, settings: NSButton, status: NSTextField,
       activity: NSProgressIndicator, logs: NSButton, emptyAdd: NSButton, clearSearch: NSButton) {
    self.settingsButton = settings
    super.init(frame: NSRect(x: 0, y: 0, width: 760, height: 656))
    identifier = .init("home.library")
    header.identifier = .init("home.header")
    let brand = NSTextField(labelWithString: "Lagrangian")
    brand.font = NativeAppDesign.Typography.font(.headerBrand)
    let identity = NSStackView(views: [brandMark, brand]); identity.spacing = 8; identity.alignment = .centerY
    brandMark.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([brandMark.widthAnchor.constraint(equalToConstant: 32), brandMark.heightAnchor.constraint(equalToConstant: 30)])
    settings.title = ""; settings.imagePosition = .imageOnly; settings.toolTip = "설정"
    settings.setAccessibilityLabel("설정"); settings.identifier = .init("home.settings")
    settings.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([settings.widthAnchor.constraint(equalToConstant: 36), settings.heightAnchor.constraint(equalToConstant: 36)])
    updateSettingsImage()
    observation = NativeDesignObservation(view: self, onChange: { [weak self] in self?.updateSettingsImage() })
    let actions = NSStackView(views: [add, settings]); actions.spacing = 8
    [identity, actions].forEach { $0.translatesAutoresizingMaskIntoConstraints = false; header.addSubview($0) }
    headerLeading = identity.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 20)
    headerTrailing = actions.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -20)
    NSLayoutConstraint.activate([
      headerLeading, identity.centerYAnchor.constraint(equalTo: header.centerYAnchor),
      headerTrailing, actions.centerYAnchor.constraint(equalTo: header.centerYAnchor),
      identity.trailingAnchor.constraint(lessThanOrEqualTo: actions.leadingAnchor, constant: -12)])
    addSubview(header)
    heading.identifier = .init("home.sectionHeading"); heading.font = NativeAppDesign.Typography.font(.sectionHeading)
    documentCount.identifier = .init("home.documentCount"); documentCount.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    searchField.identifier = .init("home.searchField"); searchField.placeholderString = "문서 제목으로 검색하기…"
    searchField.delegate = self; searchField.sendsSearchStringImmediately = true
    searchField.sendsWholeSearchString = false
    searchField.setAccessibilityLabel("문서 제목으로 검색하기")
    documentList.identifier = .init("home.documentList")
    refreshButton.identifier = .init("home.refreshStatus"); refreshButton.designRole = .accentGhost; refreshButton.alignment = .left
    refreshButton.attributedTitle = NSAttributedString(string: refreshButton.title, attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue])
    scrollView.identifier = .init("home.scrollView"); scrollView.hasVerticalScroller = true
    scrollView.drawsBackground = false; scrollView.autohidesScrollers = true
    scrollView.documentView = library; addSubview(scrollView)
    banner.identifier = .init("home.banner")
    banner.configure(status: status, activity: activity, actions: [logs, emptyAdd, clearSearch])
    [heading, documentCount, searchField, banner, documentList, refreshButton].forEach { library.addSubview($0) }
    library.onLayout = { [weak self] in self?.layoutLibrary() }
  }
  required init?(coder: NSCoder) { nil }
  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    // No automatic focus in search, including the first key-view pass.
    window?.initialFirstResponder = header.subviews.last?.subviews.first
    needsLayout = true
  }
  override func layout() {
    super.layout()
    let clearance = window.map { bounds.height - $0.contentLayoutRect.height } ?? 28
    header.frame = NSRect(x: 0, y: max(0, clearance), width: bounds.width, height: 56)
    scrollView.frame = NSRect(x: 0, y: header.frame.maxY, width: bounds.width, height: max(0, bounds.height - header.frame.maxY))
    layoutLibrary()
  }
  func reconcile(_ profiles: [Profile], activeID: String?, states: [String: NativeDocumentCardView.State], busy: Bool) {
    self.profiles = profiles
    let matches = profiles.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
    let profileIDs = Set(profiles.map(\.id))
    let matchedIDs = Set(matches.map(\.id))
    let duplicates = Dictionary(grouping: profiles, by: \.name)
    for profile in profiles {
      let card: NativeDocumentCardView
      if let existing = cards[profile.id] { card = existing }
      else {
        card = NativeDocumentCardView(profile: profile)
        card.onOpen = { [weak self, weak card] in if let card { self?.onOpen?(card.profile) } }
        card.menuProvider = { [weak self, weak card] in card.flatMap { self?.menuForProfile?($0.profile) } ?? NSMenu() }
        card.onNavigate = { [weak self, weak card] key, overflow in self?.navigate(from: card, key: key, overflow: overflow) }
        cards[profile.id] = card; documentList.addSubview(card)
      }
      card.update(profile: profile, state: states[profile.id] ?? .stopped, active: profile.id == activeID,
                  disambiguate: (duplicates[profile.name]?.count ?? 0) > 1, enabled: !busy)
      card.isHidden = !matchedIDs.contains(profile.id)
    }
    let removed = cards.keys.filter { id in !profileIDs.contains(id) }
    for id in removed { cards.removeValue(forKey: id)?.removeFromSuperview() }
    visibleIDs = matches.map(\.id)
    documentCount.stringValue = query.isEmpty ? "\(profiles.count)" : "\(matches.count) / \(profiles.count)"
    let first = visibleIDs.first.flatMap { cards[$0]?.openButton }
    searchField.nextKeyView = first ?? refreshButton
    var previous: NSView = searchField
    for id in visibleIDs {
      guard let card = cards[id] else { continue }
      previous.nextKeyView = card.openButton; card.openButton.nextKeyView = card.overflowButton; previous = card.overflowButton
    }
    previous.nextKeyView = refreshButton
    if let focus = window?.firstResponder as? NSView, focus.isHiddenOrHasHiddenAncestor { focusList() }
    needsLayout = true; layoutLibrary()
  }
  func controlTextDidChange(_ obj: Notification) {
    onSearch?()
    announce(documentCount, "문서 \(documentCount.stringValue)개")
  }
  func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
    guard commandSelector == #selector(NSResponder.cancelOperation(_:)) else { return false }
    if query.isEmpty { focusList() } else { clearSearch() }
    return true
  }
  func clearSearch() { searchField.stringValue = ""; controlTextDidChange(Notification(name: NSControl.textDidChangeNotification)); focusList() }
  func focusSearchField() {
    window?.makeFirstResponder(searchField)
    searchField.selectText(nil)
  }
  func focusList() { window?.makeFirstResponder(visibleIDs.first.flatMap { cards[$0]?.openButton } ?? refreshButton) }
  var focusedProfile: Profile? {
    cards.values.first { $0.openButton === window?.firstResponder || $0.overflowButton === window?.firstResponder }?.profile
  }
  private func navigate(from card: NativeDocumentCardView?, key: UInt16, overflow: Bool) {
    guard let card, let index = visibleIDs.firstIndex(of: card.profile.id) else { return }
    if key == 123 || key == 124 { window?.makeFirstResponder(key == 124 ? card.overflowButton : card.openButton); return }
    let next = min(max(0, index + (key == 125 ? 1 : -1)), visibleIDs.count - 1)
    if let target = cards[visibleIDs[next]] {
      window?.makeFirstResponder(overflow ? target.overflowButton : target.openButton)
      target.scrollToVisible(target.bounds)
    }
  }
  private func layoutLibrary() {
    let offset = scrollView.contentView.bounds.origin
    let width = scrollView.contentSize.width
    let padding: CGFloat = width < 600 ? 20 : 24
    let columnWidth = max(0, min(880, width - padding * 2)), x = (width - columnWidth) / 2
    let compact = bounds.width <= 580
    headerLeading.constant = x; headerTrailing.constant = -x
    let headingWidth = ceil(heading.intrinsicContentSize.width)
    heading.frame = NSRect(x: x, y: 24, width: headingWidth, height: 30)
    documentCount.frame = NSRect(x: x + headingWidth + 8, y: 31, width: 90, height: 20)
    searchField.frame = NSRect(x: compact ? x : x + columnWidth - 320, y: compact ? 66 : 25,
      width: compact ? columnWidth : 320, height: 28)
    var y: CGFloat = compact ? 114 : 82
    if !banner.isHidden { banner.frame = NSRect(x: x, y: y, width: columnWidth, height: banner.preferredHeight(width: columnWidth)); y += banner.frame.height + 20 }
    var cardY: CGFloat = 0
    for id in visibleIDs {
      guard let card = cards[id] else { continue }
      let height = card.preferredHeight(width: columnWidth)
      card.frame = NSRect(x: 0, y: cardY, width: columnWidth, height: height); card.needsLayout = true
      cardY += height + 12
    }
    documentList.frame = NSRect(x: x, y: y, width: columnWidth, height: max(0, cardY - 12))
    y += documentList.frame.height + 24
    refreshButton.frame = NSRect(x: x, y: y, width: 180, height: 32)
    library.frame = NSRect(x: 0, y: 0, width: width, height: max(scrollView.contentSize.height, y + 56))
    scrollView.contentView.scroll(to: offset); scrollView.reflectScrolledClipView(scrollView.contentView)
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    documentCount.textColor = p.secondaryInk
    header.needsDisplay = true
  }
  private func updateSettingsImage() { settingsButton.image = NativeBrandMark.orbitalDialImage(preferences: preferences) }
  override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); updateSettingsImage(); needsLayout = true }
}

final class NativeHomeHeader: NSView {
  override var isFlipped: Bool { true }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    p.paper.setFill(); bounds.fill()
    p.rule.setFill()
    NSRect(x: 0, y: bounds.maxY - 1 / (window?.backingScaleFactor ?? 2),
      width: bounds.width, height: 1 / (window?.backingScaleFactor ?? 2)).fill()
  }
}

final class NativeHomeColumn: NSView {
  var onLayout: (() -> Void)?
  override var isFlipped: Bool { true }
  override func layout() { super.layout(); onLayout?() }
}

final class NativeHomeBanner: NSView {
  private var status: NSTextField!
  private var activity: NSProgressIndicator!
  private var actions: [NSButton] = []
  var isError = false { didSet { needsDisplay = true } }
  private func statusHeight(width: CGFloat) -> CGFloat {
    let textWidth = max(1, width - (activity.isHidden ? 32 : 56))
    let font = status.font ?? NSFont.systemFont(ofSize: NSFont.systemFontSize)
    let rect = (status.stringValue as NSString).boundingRect(with: NSSize(width: textWidth, height: .greatestFiniteMagnitude),
      options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font])
    return max(ceil(font.ascender - font.descender + font.leading), ceil(rect.height))
  }
  func preferredHeight(width: CGFloat) -> CGFloat {
    32 + statusHeight(width: width) + (actions.contains { !$0.isHidden } ? 40 : 0)
  }
  override var isFlipped: Bool { true }
  func configure(status: NSTextField, activity: NSProgressIndicator, actions: [NSButton]) {
    self.status = status; self.activity = activity; self.actions = actions
    status.maximumNumberOfLines = 0; status.usesSingleLineMode = false; status.lineBreakMode = .byWordWrapping
    activity.style = .spinning; activity.controlSize = .small
    ([status, activity] + actions).forEach { addSubview($0) }
    isHidden = true
  }
  override func layout() {
    super.layout()
    activity.frame = NSRect(x: 16, y: 16, width: 16, height: 16)
    let textX: CGFloat = activity.isHidden ? 16 : 40
    status.frame = NSRect(x: textX, y: 16, width: max(0, bounds.width - textX - 16), height: statusHeight(width: bounds.width))
    var x: CGFloat = 16
    for action in actions where !action.isHidden { action.frame = NSRect(x: x, y: status.frame.maxY + 8, width: max(110, action.intrinsicContentSize.width), height: 32); x += action.frame.width + 8 }
  }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let lineWidth = 1 / (window?.backingScaleFactor ?? 2)
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: lineWidth / 2, dy: lineWidth / 2), xRadius: 12, yRadius: 12)
    p.panel.setFill(); path.fill()
    p.rule.setStroke(); path.lineWidth = lineWidth; path.stroke()
    if isError {
      NSGraphicsContext.saveGraphicsState(); path.addClip()
      p.error.setFill(); NSRect(x: 0, y: 0, width: 3, height: bounds.height).fill()
      NSGraphicsContext.restoreGraphicsState()
    }
  }
}

/// Each card has two sibling buttons. Its primary button contains only inert text.
final class NativeDocumentCardView: NSView, NSMenuDelegate {
  enum State: Equatable {
    case running, stopped, preparing, failed
    var label: String {
      switch self { case .running: return "미리보기 실행 중"; case .stopped: return "미리보기 중지됨"; case .preparing: return "문서 준비 중…"; case .failed: return "오류" }
    }
    var symbol: String { switch self { case .running: return "●"; case .stopped: return "□"; case .preparing: return "○"; case .failed: return "▲" } }
  }
  private(set) var profile: Profile
  private(set) var state: State = .stopped
  private(set) var isActive = false
  let openButton = NativeHomeCardButton()
  let overflowButton = NativeHomeCardButton()
  let titleLabel = NSTextField(wrappingLabelWithString: "")
  let detailLabel = NSTextField(labelWithString: "")
  let statusLabel = NSTextField(labelWithString: "")
  let statusShape = NSImageView()
  var onOpen: (() -> Void)?
  var menuProvider: (() -> NSMenu)?
  var onNavigate: ((UInt16, Bool) -> Void)?
  override var isFlipped: Bool { true }
  init(profile: Profile) {
    self.profile = profile
    super.init(frame: .zero)
    identifier = .init("home.card.\(profile.id)")
    openButton.identifier = .init("home.cardOpen.\(profile.id)")
    overflowButton.identifier = .init("home.cardOverflow.\(profile.id)")
    openButton.target = self; openButton.action = #selector(openCard)
    overflowButton.target = self; overflowButton.action = #selector(showActions)
    overflowButton.title = "⋯"; overflowButton.font = .systemFont(ofSize: 22)
    overflowButton.radius = 8
    openButton.onNavigate = { [weak self] in self?.onNavigate?($0, false) }
    overflowButton.onNavigate = { [weak self] in self?.onNavigate?($0, true) }
    openButton.contextMenu = { [weak self] in self?.cardMenu() }
    overflowButton.contextMenu = { [weak self] in self?.cardMenu() }
    titleLabel.font = NativeAppDesign.Typography.font(.cardTitle); titleLabel.maximumNumberOfLines = 3
    detailLabel.font = NativeAppDesign.Typography.font(.caption); detailLabel.lineBreakMode = .byTruncatingMiddle
    statusLabel.font = NativeAppDesign.Typography.font(.caption)
    [titleLabel, detailLabel, statusLabel, statusShape].forEach { $0.setAccessibilityElement(false); openButton.addSubview($0) }
    addSubview(openButton); addSubview(overflowButton)
  }
  required init?(coder: NSCoder) { nil }
  @objc private func openCard() { onOpen?() }
  func cardMenu() -> NSMenu { let menu = menuProvider?() ?? NSMenu(); menu.delegate = self; return menu }
  @objc private func showActions() { let menu = cardMenu(); menu.popUp(positioning: nil, at: NSPoint(x: 0, y: overflowButton.bounds.maxY), in: overflowButton) }
  override func menu(for event: NSEvent) -> NSMenu? { cardMenu() }
  func menuWillOpen(_ menu: NSMenu) { overflowButton.menuVisible = true }
  func menuDidClose(_ menu: NSMenu) { overflowButton.menuVisible = false; window?.makeFirstResponder(overflowButton) }
  func update(profile: Profile, state: State, active: Bool, disambiguate: Bool, enabled: Bool) {
    self.profile = profile; self.state = state; isActive = active
    titleLabel.stringValue = profile.name
    detailLabel.stringValue = URL(fileURLWithPath: profile.root).lastPathComponent + " / " + profile.entry
    detailLabel.isHidden = !disambiguate
    openButton.toolTip = "\(profile.name)\n\(profile.path(profile.entry))"
    statusLabel.stringValue = state.label
    openButton.setAccessibilityLabel("\(profile.name), \(state.label), 열기")
    overflowButton.setAccessibilityLabel("\(profile.name) 작업 메뉴")
    openButton.isEnabled = enabled
    // Copy and logs remain available while project mutations are in progress.
    overflowButton.isEnabled = true
    needsDisplay = true; needsLayout = true
  }
  func preferredHeight(width: CGFloat) -> CGFloat {
    let textWidth = max(40, width - 96)
    let size = titleLabel.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: textWidth, height: 70)) ?? .zero
    return max(22, min(64, ceil(size.height))) + (detailLabel.isHidden ? 60 : 82)
  }
  override func layout() {
    super.layout()
    openButton.frame = NSRect(x: 4, y: 4, width: max(0, bounds.width - 60), height: bounds.height - 8)
    overflowButton.frame = NSRect(x: bounds.width - 52, y: 12, width: 40, height: 40)
    let titleHeight = max(22, bounds.height - (detailLabel.isHidden ? 60 : 82))
    titleLabel.frame = NSRect(x: 16, y: 14, width: max(0, openButton.bounds.width - 24), height: titleHeight)
    detailLabel.frame = NSRect(x: 16, y: titleLabel.frame.maxY + 4, width: max(0, openButton.bounds.width - 24), height: 18)
    let statusY = (detailLabel.isHidden ? titleLabel.frame.maxY : detailLabel.frame.maxY) + 8
    statusShape.frame = NSRect(x: 16, y: statusY, width: 14, height: 14)
    statusLabel.frame = NSRect(x: 36, y: statusY - 2, width: max(0, openButton.bounds.width - 44), height: 18)
  }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let rect = bounds.insetBy(dx: 0.5, dy: 0.5)
    let path = NSBezierPath(roundedRect: rect, xRadius: NativeAppDesign.Shape.cardRadius, yRadius: NativeAppDesign.Shape.cardRadius)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow(); shadow.shadowColor = NSColor.black.withAlphaComponent(0.06); shadow.shadowBlurRadius = 3; shadow.shadowOffset = NSSize(width: 0, height: -1); shadow.set()
    p.panel.setFill(); path.fill(); NSGraphicsContext.restoreGraphicsState()
    p.rule.setStroke(); path.lineWidth = 1 / (window?.backingScaleFactor ?? 2); path.stroke()
    if isActive { p.accent.withAlphaComponent(0.65).setFill(); NSBezierPath(roundedRect: NSRect(x: 1, y: 18, width: 2.5, height: max(0, bounds.height - 36)), xRadius: 1.25, yRadius: 1.25).fill() }
    titleLabel.textColor = p.ink; detailLabel.textColor = p.secondaryInk
    let color = state == .running ? p.accent : (state == .failed ? p.error : p.secondaryInk)
    statusLabel.textColor = color; statusShape.contentTintColor = color
    let symbol: String
    switch state { case .running: symbol = "circle.fill"; case .stopped: symbol = "square"; case .preparing: symbol = "circle"; case .failed: symbol = "exclamationmark.triangle.fill" }
    statusShape.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
  }
  override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
}

final class NativeHomeCardButton: NSButton {
  var onNavigate: ((UInt16) -> Void)?
  var contextMenu: (() -> NSMenu?)?
  var radius: CGFloat = 10
  var menuVisible = false { didSet { needsDisplay = true } }
  private var hovered = false
  private var tracking: NSTrackingArea?
  override var isFlipped: Bool { true }
  override init(frame: NSRect) { super.init(frame: frame); title = ""; isBordered = false; setButtonType(.momentaryPushIn); focusRingType = .exterior }
  required init?(coder: NSCoder) { nil }
  override var acceptsFirstResponder: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
  override func resetCursorRects() { if isEnabled { addCursorRect(bounds, cursor: .pointingHand) } }
  override func updateTrackingAreas() {
    super.updateTrackingAreas(); if let tracking { removeTrackingArea(tracking) }
    let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
    addTrackingArea(area); tracking = area
  }
  override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
  override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
  override func menu(for event: NSEvent) -> NSMenu? { contextMenu?() }
  override func keyDown(with event: NSEvent) {
    if [123, 124, 125, 126].contains(event.keyCode) { onNavigate?(event.keyCode); return }
    if [36, 49, 76].contains(event.keyCode) { performClick(nil); return }
    super.keyDown(with: event)
  }
  override func draw(_ dirtyRect: NSRect) {
    let p = NativeAppDesign.palette(.current(appearance: effectiveAppearance))
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: radius, yRadius: radius)
    if isEnabled && (hovered || menuVisible || isHighlighted) { p.hover.setFill(); path.fill() }
    if menuVisible { p.accent.setStroke(); path.lineWidth = 1; path.stroke() }
    super.draw(dirtyRect)
  }
  override var focusRingMaskBounds: NSRect { bounds }
  override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill() }
}
