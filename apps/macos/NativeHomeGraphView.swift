import AppKit

/// Data model and builder for the native Math-Block Area Graph View:
/// Areas = Projects, Nodes = Exportable Math Blocks / Equations, Edges = Internal `@label` & Cross-project `#project-ref`.
struct NativeHomeGraphData: Equatable {
  struct Area: Equatable {
    let profileID: String
    let title: String
    let colorIndex: Int
    var center: CGPoint
    var hull: [CGPoint]
  }

  struct Node: Equatable {
    enum Kind: String, Equatable {
      case equation = "Equation"
      case theorem = "Theorem"
      case lemma = "Lemma"
      case definition = "Definition"
      case proposition = "Proposition"
      case block = "Block"
    }

    let id: String           // "\(profileID)::\(label)"
    let profileID: String
    let label: String
    let title: String
    let kind: Kind
    var inDegree: Int
    var position: CGPoint
    var preview = ""
    var publishedAnchor: String? = nil
    var publishedPDFPage: Int? = nil
    var radius: CGFloat { CGFloat(3.2 + 2.2 * log(1.0 + Double(inDegree))) }
  }

  struct Edge: Equatable {
    let sourceID: String
    let targetID: String
    let crossProject: Bool
  }

  struct ProjectEdge: Decodable, Equatable {
    let source: String
    let target: String
    let count: Int
    let sourceNodeID: String?
    let targetNodeID: String?

    private enum CodingKeys: String, CodingKey {
      case source, target, count
      case sourceNodeID = "sourceNodeId"
      case targetNodeID = "targetNodeId"
    }

    init(source: String, target: String, count: Int, sourceNodeID: String? = nil, targetNodeID: String? = nil) {
      self.source = source
      self.target = target
      self.count = count
      self.sourceNodeID = sourceNodeID
      self.targetNodeID = targetNodeID
    }
  }

  var areas: [Area]
  var nodes: [Node]
  var edges: [Edge]
  var projectEdges: [ProjectEdge] = []
}

enum NativeHomeGraphIndex {
  private static let excludedLabelPrefixes = [
    "flow-native-annotation-",
    "mannot-scope-",
    "mannot-",
    "local-scope-",
    "_mannot-",
    "loc-",
    "reader-",
    "flow-svg-",
    "canvas-",
    "graphic-",
    "decoration-",
  ]

  static func isExportableLabel(_ label: String) -> Bool {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.unicodeScalars.count <= 200 else { return false }
    let lower = trimmed.lowercased()
    return !excludedLabelPrefixes.contains { lower.hasPrefix($0) }
  }

  static func inferKind(label: String, displayText: String? = nil) -> NativeHomeGraphData.Node.Kind {
    let lower = (displayText ?? label).lowercased()
    if lower.hasPrefix("eq:") || lower.hasPrefix("eq-") || lower.hasPrefix("equation") || lower.contains("식") { return .equation }
    if lower.hasPrefix("thm:") || lower.hasPrefix("thm-") || lower.hasPrefix("theorem") { return .theorem }
    if lower.hasPrefix("lem:") || lower.hasPrefix("lem-") || lower.hasPrefix("lemma") { return .lemma }
    if lower.hasPrefix("def:") || lower.hasPrefix("def-") || lower.hasPrefix("definition") { return .definition }
    if lower.hasPrefix("prop:") || lower.hasPrefix("prop-") || lower.hasPrefix("proposition") { return .proposition }
    return .block
  }

  private static func isNonMathReference(label: String, title: String = "") -> Bool {
    let prefixes = ["sec:", "sec-", "ch:", "ch-", "fig:", "fig-"]
    let titlePrefixes = ["section ", "chapter ", "figure ", "§"]
    let lower = label.lowercased()
    let heading = title.lowercased()
    return prefixes.contains { lower.hasPrefix($0) } || titlePrefixes.contains { heading.hasPrefix($0) }
  }

  private struct ReaderConfiguration: Decodable {
    struct Shared: Decodable { let port: Int? }
    let shared: Shared?
  }

  private struct PublishedGraph: Decodable {
    struct Node: Decodable {
      let id: String
      let areaId: String
      let label: String
      let title: String
      let kind: String
      let preview: String?
      let url: String?
      let pdfUrl: String?
      let inDegree: Int
    }
    struct Edge: Decodable {
      let source: String
      let target: String
      let kind: String
    }
    let nodes: [Node]
    let edges: [Edge]
    let projectEdges: [NativeHomeGraphData.ProjectEdge]?
  }

  static func publishedEndpoint(configuration: URL?) throws -> URL? {
    guard let configuration else { return nil }
    let bytes: Data
    do {
      bytes = try Data(contentsOf: configuration)
    } catch CocoaError.fileReadNoSuchFile {
      return nil
    }
    guard let shared = try JSONDecoder().decode(ReaderConfiguration.self, from: bytes).shared else { return nil }
    let port = shared.port ?? 8769
    try require((1024...65535).contains(port), "Invalid shared Reader port")
    return URL(string: "http://127.0.0.1:\(port)/api/home/graph")
  }

  static func decodePublishedGraph(_ data: Data, profiles: [Profile]) throws -> NativeHomeGraphData {
    let published = try JSONDecoder().decode(PublishedGraph.self, from: data)
    let knownIDs = Set(profiles.map(\.id))
    var nodes: [String: NativeHomeGraphData.Node] = [:]
    for row in published.nodes where knownIDs.contains(row.areaId) && isExportableLabel(row.label) {
      let kind = NativeHomeGraphData.Node.Kind(rawValue: row.kind.capitalized) ?? .block
      let fragment = row.url.flatMap { URLComponents(string: $0)?.fragment }
      let pdfPage: Int? = row.pdfUrl.flatMap { URLComponents(string: $0)?.fragment }.flatMap { fragment in
        guard fragment.hasPrefix("page="), let page = Int(fragment.dropFirst("page=".count)), page > 0 else { return nil }
        return page - 1
      }
      nodes[row.id] = .init(id: row.id, profileID: row.areaId, label: row.label, title: row.title,
                            kind: kind, inDegree: max(0, row.inDegree), position: .zero,
                            preview: row.preview ?? "",
                            publishedAnchor: fragment.flatMap { $0.isEmpty ? nil : $0 }, publishedPDFPage: pdfPage)
    }
    let edges: [NativeHomeGraphData.Edge] = published.edges.compactMap { row in
      guard nodes[row.source] != nil, nodes[row.target] != nil else { return nil }
      return .init(sourceID: row.source, targetID: row.target, crossProject: row.kind == "cross")
    }
    let projectEdges = (published.projectEdges ?? []).filter { edge in
      guard edge.source != edge.target, edge.count > 0,
            knownIDs.contains(edge.source), knownIDs.contains(edge.target) else { return false }
      let validSource = edge.sourceNodeID.map { nodes[$0]?.profileID == edge.source } ?? true
      let validTarget = edge.targetNodeID.map { nodes[$0]?.profileID == edge.target } ?? true
      return validSource && validTarget
    }
    return layout(profiles: profiles, nodes: nodes, edges: edges, projectEdges: projectEdges)
  }

  static func build(profiles: [Profile], catalog: CrossProjectCatalog?) -> NativeHomeGraphData {
    var nodesByKey: [String: NativeHomeGraphData.Node] = [:]
    var edgesSet: Set<String> = []
    var edges: [NativeHomeGraphData.Edge] = []
    struct ProjectLink: Hashable {
      let source: String
      let target: String
      let sourceNodeID: String?
      let targetNodeID: String?

      var sortKey: [String] { [source, target, sourceNodeID ?? "", targetNodeID ?? ""] }
    }
    var projectLinks: [ProjectLink: Int] = [:]
    var projectKeyToProfileID: [String: String] = [:]

    if let catalog {
      for key in catalog.projects.keys {
        if let matched = catalog.matchProfile(for: key, in: profiles) {
          projectKeyToProfileID[key] = matched.id
        }
      }
    }

    // 1. Seed nodes from CrossProjectCatalog
    if let catalog {
      for (key, project) in catalog.projects {
        guard let profileID = projectKeyToProfileID[key] else { continue }
        for (label, entry) in project.references where isExportableLabel(label) {
          guard !isNonMathReference(label: label, title: entry.text) else { continue }
          let nodeID = "\(profileID)::\(label)"
          nodesByKey[nodeID] = NativeHomeGraphData.Node(
            id: nodeID,
            profileID: profileID,
            label: label,
            title: entry.text.isEmpty ? label : entry.text,
            kind: inferKind(label: label, displayText: entry.text),
            inDegree: 0,
            position: .zero
          )
        }
      }
    }

    // 2. Scan .typ sources for labels and mentions
    let labelRegex = try? NSRegularExpression(pattern: "<([A-Za-z][A-Za-z0-9_:\\-\\.]*)>")
    let mentionRegex = try? NSRegularExpression(pattern: "@([A-Za-z][A-Za-z0-9_:\\-\\.]*)")
    let crossRefRegex = try? NSRegularExpression(pattern: "(?<![\\w.#-])#?(?:project-ref|pref)\\s*\\(\\s*\"([^\"]+)\"\\s*,\\s*<([A-Za-z][A-Za-z0-9_:\\-\\.]*)>")

    struct PendingMention {
      let sourceProfileID: String
      let sourceLabel: String?
      let targetProfileID: String
      let targetLabel: String
      let crossProject: Bool
    }
    var pendingMentions: [PendingMention] = []

    for profile in profiles {
      let files = NativeTypstScannerSupport.collectTypstFiles(in: profile.root, maxFiles: 40)
      for file in files {
        guard let text = NativeTypstScannerSupport.readSource(at: file) else { continue }
        let cleaned = NativeTypstScannerSupport.stripCommentsAndRawBlocks(text)
        let blocks = splitLogicalBlocks(cleaned)
        var currentLabel: String?
        for block in blocks {
          let nsBlock = block as NSString
          let fullRange = NSRange(location: 0, length: nsBlock.length)
          let masked = NativeTypstScannerSupport.maskStringLiterals(block)
          let nsMasked = masked as NSString
          let maskedRange = NSRange(location: 0, length: nsMasked.length)
          let crossMatches = (crossRefRegex?.matches(in: block, range: fullRange) ?? []).filter {
            nsMasked.substring(with: NSRange(location: $0.range.location, length: 1)) != " "
          }
          let crossLabelRanges = crossMatches.map { $0.range(at: 2) }

          var blockDeclaredLabels: [String] = []
          if let labelMatches = labelRegex?.matches(in: masked, range: maskedRange) {
            for match in labelMatches {
              let labelRange = match.range(at: 1)
              if crossLabelRanges.contains(where: { NSIntersectionRange($0, labelRange).length > 0 }) { continue }
              let label = nsMasked.substring(with: labelRange)
              guard isExportableLabel(label) else { continue }
              let line = nsMasked.substring(with: nsMasked.lineRange(for: match.range))
              if line.trimmingCharacters(in: .whitespaces).hasPrefix("=") || isNonMathReference(label: label) {
                blockDeclaredLabels.append(label)
                nodesByKey.removeValue(forKey: "\(profile.id)::\(label)")
                continue
              }
              let nodeID = "\(profile.id)::\(label)"
              if nodesByKey[nodeID] == nil {
                nodesByKey[nodeID] = NativeHomeGraphData.Node(
                  id: nodeID,
                  profileID: profile.id,
                  label: label,
                  title: label,
                  kind: inferKind(label: label),
                  inDegree: 0,
                  position: .zero
                )
              }
              blockDeclaredLabels.append(label)
            }
          }

          let sourceLabel = blockDeclaredLabels.last ?? currentLabel
          if let declared = blockDeclaredLabels.last {
            currentLabel = declared
          }

          // Cross-project mentions `#project-ref("key", <label>)`
          for match in crossMatches {
            let targetKey = nsBlock.substring(with: match.range(at: 1))
            let targetLabel = nsBlock.substring(with: match.range(at: 2))
            guard isExportableLabel(targetLabel) else { continue }
            guard let targetProfileID = projectKeyToProfileID[targetKey]
              ?? CrossProjectCatalog.matchProfile(for: targetKey, in: profiles)?.id else { continue }
            pendingMentions.append(PendingMention(
              sourceProfileID: profile.id,
              sourceLabel: blockDeclaredLabels.last,
              targetProfileID: targetProfileID,
              targetLabel: targetLabel,
              crossProject: targetProfileID != profile.id
            ))
          }

          guard let src = sourceLabel else { continue }
          // Internal mentions `@label` (scanned on comment- and string-masked text)
          if let mentionMatches = mentionRegex?.matches(in: masked, range: maskedRange) {
            for match in mentionMatches {
              let targetLabel = nsMasked.substring(with: match.range(at: 1))
              guard isExportableLabel(targetLabel), targetLabel != src else { continue }
              pendingMentions.append(PendingMention(
                sourceProfileID: profile.id,
                sourceLabel: src,
                targetProfileID: profile.id,
                targetLabel: targetLabel,
                crossProject: false
              ))
            }
          }
        }
      }
    }

    // 3. Resolve edges and inDegree
    for mention in pendingMentions {
      let dstID = "\(mention.targetProfileID)::\(mention.targetLabel)"
      let sourceNode = mention.sourceLabel.flatMap { nodesByKey["\(mention.sourceProfileID)::\($0)"] }
      let targetNode = nodesByKey[dstID]
      guard let srcID = sourceNode?.id, targetNode != nil else {
        if mention.crossProject {
          let link = ProjectLink(source: mention.sourceProfileID, target: mention.targetProfileID,
                                 sourceNodeID: sourceNode?.id, targetNodeID: targetNode?.id)
          projectLinks[link, default: 0] += 1
          nodesByKey[dstID]?.inDegree += 1
        }
        continue
      }
      guard srcID != dstID else { continue }
      let edgeKey = "\(srcID)->\(dstID)"
      guard !edgesSet.contains(edgeKey) else { continue }
      edgesSet.insert(edgeKey)
      edges.append(NativeHomeGraphData.Edge(sourceID: srcID, targetID: dstID, crossProject: mention.crossProject))
      nodesByKey[dstID]?.inDegree += 1
    }

    let projectEdges = projectLinks.sorted { $0.key.sortKey.lexicographicallyPrecedes($1.key.sortKey) }.map { link, count in
      NativeHomeGraphData.ProjectEdge(source: link.source, target: link.target, count: count,
                                      sourceNodeID: link.sourceNodeID, targetNodeID: link.targetNodeID)
    }
    return layout(profiles: profiles, nodes: nodesByKey, edges: edges, projectEdges: projectEdges)
  }

  private static func layout(profiles: [Profile], nodes: [String: NativeHomeGraphData.Node],
                             edges: [NativeHomeGraphData.Edge],
                             projectEdges: [NativeHomeGraphData.ProjectEdge]) -> NativeHomeGraphData {
    var nodesByKey = nodes
    var areas: [NativeHomeGraphData.Area] = []
    let count = max(1, profiles.count)
    let ringRadius: CGFloat = count <= 1 ? 0 : max(170, CGFloat(count) * 34)
    for (idx, profile) in profiles.enumerated() {
      let angle = (CGFloat(idx) / CGFloat(count)) * .pi * 2 - .pi / 2
      let center = count == 1 ? CGPoint.zero : CGPoint(x: cos(angle) * ringRadius, y: sin(angle) * ringRadius)
      var projectNodes = nodesByKey.values.filter { $0.profileID == profile.id }
      projectNodes.sort {
        if $0.inDegree != $1.inDegree { return $0.inDegree > $1.inDegree }
        return $0.label < $1.label
      }
      var points: [CGPoint] = []
      let goldenAngle: CGFloat = 2.39996323
      for (nIdx, node) in projectNodes.enumerated() {
        let r = nIdx == 0 ? 0 : 18.0 + 13.5 * sqrt(CGFloat(nIdx))
        let theta = CGFloat(nIdx) * goldenAngle
        let pos = CGPoint(x: center.x + cos(theta) * r, y: center.y + sin(theta) * r)
        nodesByKey[node.id]?.position = pos
        points.append(pos)
      }
      let hull = paddedHull(around: points, center: center, padding: 34)
      areas.append(NativeHomeGraphData.Area(
        profileID: profile.id,
        title: profile.displayName,
        colorIndex: idx,
        center: center,
        hull: hull
      ))
    }

    let sortedNodes = nodesByKey.values.sorted { $0.id < $1.id }
    return NativeHomeGraphData(areas: areas, nodes: sortedNodes, edges: edges, projectEdges: projectEdges)
  }

  private static func splitLogicalBlocks(_ text: String) -> [String] {
    var blocks: [String] = []
    var current: [String] = []
    var bracketDepth = 0
    var parenDepth = 0
    let trailingLabelRegex = try? NSRegularExpression(pattern: "<[A-Za-z][A-Za-z0-9_:\\-\\.]*>\\s*$")

    func flush() {
      if !current.isEmpty {
        blocks.append(current.joined(separator: "\n"))
        current.removeAll()
      }
    }

    for line in text.components(separatedBy: .newlines) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty && bracketDepth == 0 && parenDepth == 0 {
        flush()
        continue
      }
      if bracketDepth == 0 && parenDepth == 0 && trimmed.hasPrefix("=") {
        flush()
      }
      current.append(line)
      var inString = false
      let chars = Array(line)
      var i = 0
      while i < chars.count {
        let ch = chars[i]
        if inString {
          if ch == "\\" && i + 1 < chars.count { i += 2; continue }
          if ch == "\"" { inString = false }
        } else {
          if ch == "\"" { inString = true }
          else if ch == "[" { bracketDepth += 1 }
          else if ch == "]" { bracketDepth = max(0, bracketDepth - 1) }
          else if ch == "(" { parenDepth += 1 }
          else if ch == ")" { parenDepth = max(0, parenDepth - 1) }
        }
        i += 1
      }
      if bracketDepth == 0 && parenDepth == 0 {
        let ns = trimmed as NSString
        if trailingLabelRegex?.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)) != nil {
          flush()
        }
      }
    }
    flush()
    return blocks
  }

  private static func paddedHull(around points: [CGPoint], center: CGPoint, padding: CGFloat) -> [CGPoint] {
    guard !points.isEmpty else {
      return (0..<12).map { i in
        let a = CGFloat(i) / 12.0 * .pi * 2
        return CGPoint(x: center.x + cos(a) * padding, y: center.y + sin(a) * padding)
      }
    }
    if points.count < 3 {
      let maxDist = points.map { hypot($0.x - center.x, $0.y - center.y) }.max() ?? 0
      let r = max(padding, maxDist + padding)
      return (0..<16).map { i in
        let a = CGFloat(i) / 16.0 * .pi * 2
        return CGPoint(x: center.x + cos(a) * r, y: center.y + sin(a) * r)
      }
    }
    // Andrew's monotone chain convex hull
    let sorted = points.sorted { $0.x == $1.x ? $0.y < $1.y : $0.x < $1.x }
    func cross(_ o: CGPoint, _ a: CGPoint, _ b: CGPoint) -> CGFloat {
      (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
    }
    var lower: [CGPoint] = []
    for p in sorted {
      while lower.count >= 2 && cross(lower[lower.count - 2], lower[lower.count - 1], p) <= 0 {
        lower.removeLast()
      }
      lower.append(p)
    }
    var upper: [CGPoint] = []
    for p in sorted.reversed() {
      while upper.count >= 2 && cross(upper[upper.count - 2], upper[upper.count - 1], p) <= 0 {
        upper.removeLast()
      }
      upper.append(p)
    }
    lower.removeLast()
    upper.removeLast()
    let hull = lower + upper
    // Expand outward from centroid by padding
    let cx = hull.map(\.x).reduce(0, +) / CGFloat(hull.count)
    let cy = hull.map(\.y).reduce(0, +) / CGFloat(hull.count)
    return hull.map { pt in
      let dx = pt.x - cx, dy = pt.y - cy
      let len = max(1, hypot(dx, dy))
      return CGPoint(x: pt.x + (dx / len) * padding, y: pt.y + (dy / len) * padding)
    }
  }
}

/// Interactive CoreGraphics Graph View with Area hulls, Math-Block nodes, Mention edges,
/// filter toggles, pan/zoom, and floating right inspector card.
final class NativeHomeGraphView: NSView {
  enum FilterMode: Int, CaseIterable {
    case all = 0
    case hideIsolated = 1
    case highlightCrossProject = 2

    var title: String {
      switch self {
      case .all: return "전체 블록"
      case .hideIsolated: return "고립 블록 숨김"
      case .highlightCrossProject: return "프로젝트 간 인용 강조"
      }
    }
  }

  let backButton = NativeDesignButton(title: "← 문서 목록", target: nil, action: nil)
  private let toolbar = NSView()
  private let graphStatus = NSTextField(labelWithString: "")
  private let legend = NSTextField(wrappingLabelWithString: "")
  private var filterButtons: [NativeDesignButton] = []
  private let zoomOutButton = NativeDesignButton(title: "−", target: nil, action: nil)
  private let zoomResetButton = NativeDesignButton(title: "100%", target: nil, action: nil)
  private let zoomInButton = NativeDesignButton(title: "+", target: nil, action: nil)
  let canvas = NativeHomeGraphCanvasView()
  private let inspector = NSView()
  private let inspectorTitle = NSTextField(wrappingLabelWithString: "")
  private let inspectorSubtitle = NSTextField(labelWithString: "")
  private let inspectorMentions = NSTextField(wrappingLabelWithString: "")
  private let inspectorOpenButton = NativeDesignButton(title: "문서 열기", target: nil, action: nil)
  private let inspectorPDFButton = NativeDesignButton(title: "PDF", target: nil, action: nil)
  private let inspectorCloseButton = NativeDesignButton(title: "✕", target: nil, action: nil)

  private(set) var filterMode: FilterMode = .all
  private(set) var graphData = NativeHomeGraphData(areas: [], nodes: [], edges: [])
  private var profiles: [Profile] = []
  private var selectedNode: NativeHomeGraphData.Node?
  private let buildQueue = DispatchQueue(label: "lagrangian.home.graph.build", qos: .userInitiated)
  private var observation: NativeDesignObservation?
  private var loadGeneration = 0

  var preferencesOverride: NativeAppDesign.Preferences? { didSet { refreshAppearance() } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  var onBack: (() -> Void)?
  var onOpenProfile: ((Profile, String) -> Void)?
  var onOpenPDF: ((Profile, Int?) -> Void)?
  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    identifier = .init("home.graphView")
    isHidden = true

    addSubview(canvas)
    addSubview(toolbar)
    graphStatus.font = NativeAppDesign.Typography.font(.caption)
    graphStatus.alignment = .center
    graphStatus.isHidden = true
    addSubview(graphStatus)
    legend.alignment = .right
    legend.setAccessibilityLabel("교차 인용 유형. 본문에서 인용, 블록에서 인용")
    addSubview(legend)

    backButton.identifier = .init("home.graph.back")
    backButton.designRole = .ghost
    backButton.target = self; backButton.action = #selector(handleBack)
    toolbar.addSubview(backButton)

    for mode in FilterMode.allCases {
      let btn = NativeDesignButton(title: mode.title, target: self, action: #selector(selectFilter(_:)))
      btn.tag = mode.rawValue
      btn.identifier = .init("home.graph.filter.\(mode.rawValue)")
      btn.font = .systemFont(ofSize: 12, weight: .medium)
      filterButtons.append(btn)
      toolbar.addSubview(btn)
    }

    for (btn, sel, id) in [
      (zoomOutButton, #selector(zoomOut), "home.graph.zoomOut"),
      (zoomResetButton, #selector(zoomReset), "home.graph.zoomReset"),
      (zoomInButton, #selector(zoomIn), "home.graph.zoomIn"),
    ] {
      btn.target = self; btn.action = sel; btn.designRole = .ghost
      btn.identifier = .init(id)
      toolbar.addSubview(btn)
    }

    inspector.wantsLayer = true
    inspector.isHidden = true
    inspector.identifier = .init("home.graph.inspector")
    inspectorTitle.font = NativeAppDesign.Typography.font(.cardTitle)
    inspectorSubtitle.font = NativeAppDesign.Typography.font(.caption)
    inspectorMentions.font = NativeAppDesign.Typography.font(.caption)
    inspectorMentions.maximumNumberOfLines = 8
    inspectorOpenButton.designRole = .primary
    inspectorOpenButton.target = self; inspectorOpenButton.action = #selector(openSelectedDocument)
    inspectorPDFButton.designRole = .standard
    inspectorPDFButton.imagePosition = .imageLeading
    inspectorPDFButton.target = self; inspectorPDFButton.action = #selector(openSelectedPDF)
    inspectorCloseButton.designRole = .ghost
    inspectorCloseButton.target = self; inspectorCloseButton.action = #selector(closeInspector)
    [inspectorTitle, inspectorSubtitle, inspectorMentions, inspectorOpenButton, inspectorPDFButton, inspectorCloseButton].forEach {
      inspector.addSubview($0)
    }
    addSubview(inspector)

    canvas.onSelectNode = { [weak self] node in
      self?.showInspector(for: node)
    }
    canvas.onZoomChanged = { [weak self] scale in
      self?.zoomResetButton.title = "\(Int(round(scale * 100)))%"
    }

    observation = NativeDesignObservation(view: self, onChange: { [weak self] in self?.refreshAppearance() })
    refreshAppearance()
  }

  required init?(coder: NSCoder) { nil }

  func reload(profiles: [Profile], catalog: CrossProjectCatalog?, configuration: URL?) {
    self.profiles = profiles
    loadGeneration += 1
    let generation = loadGeneration
    closeInspector()
    graphData = NativeHomeGraphData(areas: [], nodes: [], edges: [])
    canvas.graphData = graphData
    graphStatus.stringValue = "연결 그래프를 불러오는 중…"
    graphStatus.isHidden = false
    let finish: (NativeHomeGraphData?) -> Void = { [weak self] built in
      DispatchQueue.main.async {
        guard let self, generation == self.loadGeneration, !self.isHidden else { return }
        guard let built else {
          self.graphStatus.stringValue = "연결 그래프를 불러오지 못했습니다."
          return
        }
        self.graphData = built
        self.canvas.graphData = built
        self.canvas.fitToView()
        self.graphStatus.isHidden = !built.nodes.isEmpty || !built.projectEdges.isEmpty
        self.graphStatus.stringValue = "표시할 수식·정리 블록이 아직 없습니다."
      }
    }
    buildQueue.async {
      do {
        guard let endpoint = try NativeHomeGraphIndex.publishedEndpoint(configuration: configuration) else {
          finish(NativeHomeGraphIndex.build(profiles: profiles, catalog: catalog))
          return
        }
        let request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
        Task {
          do {
            let response = try await NativeReaderNetwork.urlSession().send(
              request, 16 * 1024 * 1024, before: Date().addingTimeInterval(4))
            try require(response.status == 200, "Could not load the published graph")
            finish(try NativeHomeGraphIndex.decodePublishedGraph(response.data, profiles: profiles))
          } catch {
            finish(nil)
          }
        }
      } catch {
        finish(nil)
      }
    }
  }

  func setGraphDataForTesting(_ data: NativeHomeGraphData, profiles: [Profile]) {
    loadGeneration += 1
    graphStatus.isHidden = true
    self.profiles = profiles
    self.graphData = data
    self.canvas.graphData = data
    self.canvas.fitToView()
  }

  @objc private func handleBack() { onBack?() }

  @objc private func selectFilter(_ sender: NSButton) {
    filterMode = FilterMode(rawValue: sender.tag) ?? .all
    canvas.filterMode = filterMode
    refreshAppearance()
  }

  @objc private func zoomIn() { canvas.adjustZoom(factor: 1.25) }
  @objc private func zoomOut() { canvas.adjustZoom(factor: 0.8) }
  @objc private func zoomReset() { canvas.fitToView() }
  @objc private func closeInspector() {
    selectedNode = nil
    canvas.selectedNodeID = nil
    inspector.isHidden = true
  }

  @objc private func openSelectedDocument() {
    guard let node = selectedNode, let profile = profiles.first(where: { $0.id == node.profileID }) else { return }
    onOpenProfile?(profile, node.publishedAnchor ?? node.label)
  }

  @objc private func openSelectedPDF() {
    guard let node = selectedNode, let profile = profiles.first(where: { $0.id == node.profileID }) else { return }
    onOpenPDF?(profile, node.publishedPDFPage)
  }

  func selectNodeForTesting(_ node: NativeHomeGraphData.Node?) {
    canvas.selectedNodeID = node?.id
    showInspector(for: node)
  }

  func openSelectedDocumentForTesting(openPDF: Bool = false) {
    if openPDF { openSelectedPDF() } else { openSelectedDocument() }
  }

  private func showInspector(for node: NativeHomeGraphData.Node?) {
    selectedNode = node
    guard let node else {
      inspector.isHidden = true
      return
    }
    let areaTitle = graphData.areas.first(where: { $0.profileID == node.profileID })?.title ?? node.profileID
    inspectorTitle.stringValue = node.title
    inspectorSubtitle.stringValue = "\(areaTitle) · \(node.kind.rawValue) · <\(node.label)>"
    let incoming = graphData.edges.filter { $0.targetID == node.id }
    let prose = graphData.projectEdges.filter { $0.targetNodeID == node.id }
    let proseCount = prose.reduce(0.0) { $0 + Double($1.count) }
    let internalCount = incoming.filter { !$0.crossProject }.count
    if incoming.isEmpty && prose.isEmpty {
      inspectorMentions.stringValue = "아직 이 블록을 인용한 곳이 없습니다."
    } else {
      let blockSources = incoming.prefix(5).compactMap { edge in
        graphData.nodes.first(where: { $0.id == edge.sourceID }).map { src in
          (edge.crossProject ? "↗ " : "· ") + src.title
        }
      }
      let proseSources = prose.prefix(5).map { edge in
        let project = graphData.areas.first { $0.profileID == edge.source }?.title ?? edge.source
        let count = edge.count > 1 ? " \(edge.count)건" : ""
        return "↗ \(project) · 본문\(count)"
      }
      let sources = (proseSources + blockSources).prefix(5).joined(separator: "\n")
      let total = (Double(incoming.count) + proseCount).formatted(.number.precision(.fractionLength(0)))
      let cross = (Double(incoming.count - internalCount) + proseCount).formatted(.number.precision(.fractionLength(0)))
      inspectorMentions.stringValue = "피인용 \(total)건 (내부 \(internalCount) · 프로젝트 간 \(cross))\n\(sources)"
    }
    if !node.preview.isEmpty {
      inspectorMentions.stringValue = node.preview + "\n\n" + inspectorMentions.stringValue
    }
    inspector.isHidden = false
    needsLayout = true
  }

  override func layout() {
    super.layout()
    toolbar.frame = NSRect(x: 0, y: 0, width: bounds.width, height: 48)
    canvas.frame = NSRect(x: 0, y: 48, width: bounds.width, height: max(0, bounds.height - 48))
    graphStatus.frame = NSRect(x: 16, y: 64, width: max(0, bounds.width - 32), height: 28)
    let legendSize = legend.attributedStringValue.size()
    legend.frame = NSRect(x: bounds.width - legendSize.width - 20, y: bounds.height - legendSize.height - 16,
                          width: ceil(legendSize.width) + 2, height: ceil(legendSize.height))

    backButton.frame = NSRect(x: 16, y: 8, width: 108, height: 32)
    var fx: CGFloat = 136
    for btn in filterButtons {
      let w = ceil(btn.intrinsicContentSize.width)
      btn.frame = NSRect(x: fx, y: 9, width: w, height: 30)
      fx += w + 6
    }
    zoomInButton.frame = NSRect(x: bounds.width - 48, y: 9, width: 32, height: 30)
    zoomResetButton.frame = NSRect(x: bounds.width - 106, y: 9, width: 54, height: 30)
    zoomOutButton.frame = NSRect(x: bounds.width - 142, y: 9, width: 32, height: 30)

    let inspectorWidth: CGFloat = min(280, max(220, bounds.width * 0.34))
    let inspectorHeight: CGFloat = 236
    inspector.frame = NSRect(x: bounds.width - inspectorWidth - 16, y: 64, width: inspectorWidth, height: inspectorHeight)
    inspectorCloseButton.frame = NSRect(x: inspectorWidth - 34, y: 8, width: 26, height: 26)
    inspectorTitle.frame = NSRect(x: 16, y: 14, width: inspectorWidth - 54, height: 38)
    inspectorSubtitle.frame = NSRect(x: 16, y: 54, width: inspectorWidth - 32, height: 18)
    inspectorMentions.frame = NSRect(x: 16, y: 78, width: inspectorWidth - 32, height: 102)
    inspectorOpenButton.frame = NSRect(x: 16, y: inspectorHeight - 44, width: (inspectorWidth - 40) * 0.58, height: 30)
    inspectorPDFButton.frame = NSRect(x: inspectorOpenButton.frame.maxX + 8, y: inspectorHeight - 44,
                                      width: (inspectorWidth - 40) * 0.42, height: 30)
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    refreshAppearance()
  }

  private func refreshAppearance() {
    let p = NativeAppDesign.palette(preferences)
    canvas.preferencesOverride = preferencesOverride
    for (idx, btn) in filterButtons.enumerated() {
      btn.designRole = idx == filterMode.rawValue ? .primary : .ghost
      btn.preferencesOverride = preferencesOverride
    }
    [backButton, zoomOutButton, zoomResetButton, zoomInButton, inspectorOpenButton, inspectorPDFButton, inspectorCloseButton].forEach {
      $0.preferencesOverride = preferencesOverride
    }
    inspectorPDFButton.image = NativeBrandMark.pdfFolioImage(pointSize: 16, preferences: preferences)
    inspectorTitle.textColor = p.ink
    graphStatus.textColor = p.secondaryInk
    let caption = NativeAppDesign.Typography.font(.caption)
    let legendText = NSMutableAttributedString()
    for (symbol, label) in [("⟶ ", "본문에서 인용\n"), ("•─• ", "블록에서 인용")] {
      legendText.append(NSAttributedString(string: symbol, attributes: [.font: caption, .foregroundColor: p.accent]))
      legendText.append(NSAttributedString(string: label, attributes: [.font: caption, .foregroundColor: p.secondaryInk]))
    }
    legend.attributedStringValue = legendText
    needsLayout = true
    inspectorSubtitle.textColor = p.secondaryInk
    inspectorMentions.textColor = p.secondaryInk
    inspector.layer?.backgroundColor = p.panel.cgColor
    inspector.layer?.cornerRadius = 14
    inspector.layer?.borderColor = p.rule.cgColor
    inspector.layer?.borderWidth = 1
    inspector.layer?.shadowColor = NSColor.black.cgColor
    inspector.layer?.shadowOpacity = preferences.theme == .dark ? 0.45 : 0.14
    inspector.layer?.shadowRadius = 16
    inspector.layer?.shadowOffset = CGSize(width: 0, height: -4)
    needsDisplay = true
    canvas.needsDisplay = true
  }
}

/// Spatial Quadtree for fast O(log N) hit-testing of graph nodes, padded by `maxNodeRadius`.
final class NativeGraphQuadtree {
  let bounds: CGRect
  private let capacity: Int
  private let maxDepth: Int
  private let depth: Int
  private var items: [NativeHomeGraphData.Node] = []
  private var children: [NativeGraphQuadtree]?
  private(set) var maxNodeRadius: CGFloat = 0

  init(bounds: CGRect, capacity: Int = 16, maxDepth: Int = 8, depth: Int = 0) {
    self.bounds = bounds
    self.capacity = capacity
    self.maxDepth = maxDepth
    self.depth = depth
  }

  static func build(from nodes: [NativeHomeGraphData.Node]) -> NativeGraphQuadtree {
    guard !nodes.isEmpty else {
      return NativeGraphQuadtree(bounds: CGRect(x: -500, y: -500, width: 1000, height: 1000))
    }
    var minX = CGFloat.greatestFiniteMagnitude
    var minY = CGFloat.greatestFiniteMagnitude
    var maxX = -CGFloat.greatestFiniteMagnitude
    var maxY = -CGFloat.greatestFiniteMagnitude
    for node in nodes {
      minX = min(minX, node.position.x)
      minY = min(minY, node.position.y)
      maxX = max(maxX, node.position.x)
      maxY = max(maxY, node.position.y)
    }
    let pad: CGFloat = 64
    let rect = CGRect(x: minX - pad, y: minY - pad, width: max(128, maxX - minX + pad * 2), height: max(128, maxY - minY + pad * 2))
    let tree = NativeGraphQuadtree(bounds: rect)
    for node in nodes { tree.insert(node) }
    return tree
  }

  func insert(_ node: NativeHomeGraphData.Node) {
    guard bounds.contains(node.position) else { return }
    maxNodeRadius = max(maxNodeRadius, node.radius)
    if let children {
      for child in children where child.bounds.contains(node.position) {
        child.insert(node)
        return
      }
    }
    items.append(node)
    if items.count > capacity && depth < maxDepth && children == nil {
      subdivide()
    }
  }

  private func subdivide() {
    let hw = bounds.width / 2
    let hh = bounds.height / 2
    let x = bounds.minX, y = bounds.minY
    let quads = [
      NativeGraphQuadtree(bounds: CGRect(x: x, y: y, width: hw, height: hh), capacity: capacity, maxDepth: maxDepth, depth: depth + 1),
      NativeGraphQuadtree(bounds: CGRect(x: x + hw, y: y, width: hw, height: hh), capacity: capacity, maxDepth: maxDepth, depth: depth + 1),
      NativeGraphQuadtree(bounds: CGRect(x: x, y: y + hh, width: hw, height: hh), capacity: capacity, maxDepth: maxDepth, depth: depth + 1),
      NativeGraphQuadtree(bounds: CGRect(x: x + hw, y: y + hh, width: hw, height: hh), capacity: capacity, maxDepth: maxDepth, depth: depth + 1),
    ]
    children = quads
    let existing = items
    items.removeAll()
    for node in existing {
      var placed = false
      for child in quads where child.bounds.contains(node.position) {
        child.insert(node)
        placed = true
        break
      }
      if !placed { items.append(node) }
    }
  }

  func query(point: CGPoint, radius: CGFloat) -> [NativeHomeGraphData.Node] {
    let expanded = bounds.insetBy(dx: -(radius + maxNodeRadius), dy: -(radius + maxNodeRadius))
    guard expanded.contains(point) else { return [] }
    var result: [NativeHomeGraphData.Node] = []
    for node in items {
      let limit = radius + node.radius
      if hypot(node.position.x - point.x, node.position.y - point.y) <= limit {
        result.append(node)
      }
    }
    if let children {
      for child in children {
        result.append(contentsOf: child.query(point: point, radius: radius))
      }
    }
    return result
  }
}

final class NativeHomeGraphCanvasView: NSView {
  private struct AreaGeometry {
    let path: CGPath
    let center: CGPoint
    let radius: CGFloat
    let labelPosition: CGPoint

    func boundary(toward point: CGPoint) -> CGPoint {
      let dx = point.x - center.x, dy = point.y - center.y
      let length = hypot(dx, dy)
      guard length > 0 else { return center }
      let ux = dx / length, uy = dy / length
      var inside: CGFloat = 0
      var outside = radius
      for _ in 0..<12 {
        let distance = (inside + outside) / 2
        if path.contains(CGPoint(x: center.x + ux * distance, y: center.y + uy * distance)) {
          inside = distance
        } else {
          outside = distance
        }
      }
      return CGPoint(x: center.x + ux * inside, y: center.y + uy * inside)
    }
  }

  var graphData = NativeHomeGraphData(areas: [], nodes: [], edges: []) { didSet { rebuildSpatialIndex(); needsDisplay = true } }
  var filterMode: NativeHomeGraphView.FilterMode = .all { didSet { rebuildSpatialIndex(); needsDisplay = true } }
  var selectedNodeID: String? { didSet { needsDisplay = true } }
  var preferencesOverride: NativeAppDesign.Preferences? { didSet { needsDisplay = true } }
  var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
  var onSelectNode: ((NativeHomeGraphData.Node?) -> Void)?
  var onZoomChanged: ((CGFloat) -> Void)?

  private(set) var cachedVisibleNodes: [NativeHomeGraphData.Node] = []
  private(set) var spatialIndex = NativeGraphQuadtree.build(from: [])
  private var panOffset = CGPoint.zero
  private var focus = CGPoint.zero
  private var zoomScale: CGFloat = 1.0
  private var dragOrigin: CGPoint?
  private var panOrigin = CGPoint.zero
  private var didDrag = false

  private static let areaPastelHexes: [UInt32] = [0x514A83, 0x56765B, 0x8F6A1E, 0x3D6B82, 0x8C4A68, 0x5A668C]

  override var isFlipped: Bool { true }

  private func rebuildSpatialIndex() {
    if filterMode == .hideIsolated {
      let connected = Set(graphData.edges.flatMap { [$0.sourceID, $0.targetID] })
        .union(graphData.projectEdges.flatMap { [$0.sourceNodeID, $0.targetNodeID].compactMap { $0 } })
      cachedVisibleNodes = graphData.nodes.filter { connected.contains($0.id) }
    } else {
      cachedVisibleNodes = graphData.nodes
    }
    spatialIndex = NativeGraphQuadtree.build(from: cachedVisibleNodes)
  }

  func fitToView() {
    zoomScale = 1.0
    panOffset = .zero
    onZoomChanged?(zoomScale)
    needsDisplay = true
  }

  func adjustZoom(factor: CGFloat, at anchor: CGPoint? = nil) {
    let next = min(3.5, max(0.35, zoomScale * factor))
    guard next != zoomScale else { return }
    let anchor = anchor ?? CGPoint(x: bounds.midX, y: bounds.midY)
    focus = viewToWorld(anchor)
    zoomScale = next
    panOffset = CGPoint(x: anchor.x - bounds.midX - focus.x * next,
                        y: anchor.y - bounds.midY - focus.y * next)
    onZoomChanged?(zoomScale)
    needsDisplay = true
  }

  private func project(_ pt: CGPoint, inverse: Bool = false) -> CGPoint {
    let strength = min(1.5, max(0, zoomScale - 1) * 0.45)
    guard strength > 0 else { return pt }
    let dx = pt.x - focus.x, dy = pt.y - focus.y, distance = hypot(dx, dy)
    let radius: CGFloat = 135
    let b = radius * (1 + strength) - distance
    let scale = inverse ? 2 * radius / (sqrt(b*b + 4*radius*distance) + b)
                        : 1 + strength * radius / (radius + distance)
    return CGPoint(x: focus.x + dx * scale, y: focus.y + dy * scale)
  }

  func worldToView(_ point: CGPoint) -> CGPoint {
    let pt = project(point)
    return CGPoint(
      x: bounds.midX + (pt.x * zoomScale) + panOffset.x,
      y: bounds.midY + (pt.y * zoomScale) + panOffset.y
    )
  }

  func viewToWorld(_ pt: CGPoint) -> CGPoint {
    project(CGPoint(
      x: (pt.x - bounds.midX - panOffset.x) / zoomScale,
      y: (pt.y - bounds.midY - panOffset.y) / zoomScale
    ), inverse: true)
  }

  func hitTestNode(at viewPoint: CGPoint) -> NativeHomeGraphData.Node? {
    let worldPoint = viewToWorld(viewPoint)
    let worldSlack = max(10.0, 4.0) / zoomScale
    let candidates = spatialIndex.query(point: worldPoint, radius: worldSlack)
    var best: (node: NativeHomeGraphData.Node, dist: CGFloat)?
    for node in candidates {
      let viewPt = worldToView(node.position)
      let dist = hypot(viewPt.x - viewPoint.x, viewPt.y - viewPoint.y)
      let hitRadius = max(10, node.radius * zoomScale + 4)
      if dist <= hitRadius, best == nil || dist < best!.dist {
        best = (node, dist)
      }
    }
    return best?.node
  }

  override func magnify(with event: NSEvent) {
    adjustZoom(factor: 1.0 + event.magnification, at: convert(event.locationInWindow, from: nil))
  }

  override func scrollWheel(with event: NSEvent) {
    if event.modifierFlags.contains(.command) {
      adjustZoom(factor: event.scrollingDeltaY > 0 ? 1.08 : 0.92, at: convert(event.locationInWindow, from: nil))
    } else {
      panOffset.x += event.scrollingDeltaX
      panOffset.y += event.scrollingDeltaY
      needsDisplay = true
    }
  }

  override func mouseDown(with event: NSEvent) {
    dragOrigin = convert(event.locationInWindow, from: nil)
    panOrigin = panOffset
    didDrag = false
  }

  override func mouseDragged(with event: NSEvent) {
    guard let origin = dragOrigin else { return }
    let point = convert(event.locationInWindow, from: nil)
    let dx = point.x - origin.x, dy = point.y - origin.y
    if hypot(dx, dy) > 3 { didDrag = true }
    panOffset = CGPoint(x: panOrigin.x + dx, y: panOrigin.y + dy)
    needsDisplay = true
  }

  override func mouseUp(with event: NSEvent) {
    defer { dragOrigin = nil }
    guard !didDrag else { return }
    let point = convert(event.locationInWindow, from: nil)
    let hit = hitTestNode(at: point)
    selectedNodeID = hit?.id
    onSelectNode?(hit)
  }

  override func draw(_ dirtyRect: NSRect) {
    guard let context = NSGraphicsContext.current?.cgContext else { return }
    let p = NativeAppDesign.palette(preferences)
    p.paper.setFill()
    bounds.fill()

    // 1. Project Area Hulls
    var areaGeometry: [String: AreaGeometry] = [:]
    for area in graphData.areas {
      guard area.hull.count >= 3 else { continue }
      let tint = NativeAppDesign.color(Self.areaPastelHexes[area.colorIndex % Self.areaPastelHexes.count])
      let path = CGMutablePath()
      let viewHull = area.hull.map(worldToView)
      path.move(to: viewHull[0])
      for pt in viewHull.dropFirst() { path.addLine(to: pt) }
      path.closeSubpath()
      let center = CGPoint(x: viewHull.map(\.x).reduce(0, +) / CGFloat(viewHull.count),
                           y: viewHull.map(\.y).reduce(0, +) / CGFloat(viewHull.count))
      let radius = viewHull.map { hypot($0.x - center.x, $0.y - center.y) }.max() ?? 0
      let viewCenter = worldToView(area.center)
      let minY = viewHull.map(\.y).min() ?? viewCenter.y
      let labelPosition = CGPoint(x: viewCenter.x, y: minY - 18)
      areaGeometry[area.profileID] = AreaGeometry(path: path, center: center, radius: radius,
                                                  labelPosition: labelPosition)
      context.saveGState()
      context.setFillColor(tint.withAlphaComponent(preferences.theme == .dark ? 0.14 : 0.08).cgColor)
      context.setStrokeColor(tint.withAlphaComponent(preferences.theme == .dark ? 0.35 : 0.25).cgColor)
      context.setLineWidth(1)
      context.addPath(path)
      context.drawPath(using: .fillStroke)
      context.restoreGState()
    }

    let nodes = cachedVisibleNodes
    let nodeMap = Dictionary(uniqueKeysWithValues: nodes.map { ($0.id, $0) })

    let cell: CGFloat = 48
    let columns = Int(ceil(bounds.width / cell)) + 1
    var buckets: [Int: [CGRect]] = [:]
    func visitCells(_ box: CGRect, visit: (Int) -> Bool) -> Bool {
      let clipped = box.intersection(bounds)
      guard !clipped.isNull else { return false }
      let firstX = Int(floor((clipped.minX - bounds.minX) / cell))
      let lastX = Int(floor((clipped.maxX - bounds.minX) / cell))
      let firstY = Int(floor((clipped.minY - bounds.minY) / cell))
      let lastY = Int(floor((clipped.maxY - bounds.minY) / cell))
      for y in firstY...lastY {
        for x in firstX...lastX where visit(y * columns + x) { return true }
      }
      return false
    }
    func reserve(_ box: CGRect) {
      _ = visitCells(box) { key in
        buckets[key, default: []].append(box)
        return false
      }
    }
    for node in nodes {
      let point = worldToView(node.position), r = max(2.5, node.radius * zoomScale)
      reserve(CGRect(x: point.x-r, y: point.y-r, width: 2*r, height: 2*r))
    }
    func place(_ title: NSAttributedString, at origin: CGPoint) -> Bool {
      let rect = CGRect(origin: origin, size: title.size()).insetBy(dx: -2, dy: -1)
      guard bounds.contains(rect), !visitCells(rect, visit: { key in
        buckets[key]?.contains(where: { $0.intersects(rect) }) == true
      }) else { return false }
      reserve(rect)
      title.draw(at: origin)
      return true
    }
    var edgeLabels: [(start: CGPoint, control: CGPoint, tip: CGPoint, name: String, priority: Int)] = []

    // 2. Mention Edges (Internal hairline + Cross-project accent Bézier bridges)
    func drawEdge(from a: CGPoint, to b: CGPoint, crossProject: Bool,
                  fade: Bool = false, arrow: Bool = false, targetRadius: CGFloat = 0, focused: Bool = false, count: Int = 1) {
      let mid = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
      let dx = b.x - a.x, dy = b.y - a.y
      let curveOffset: CGFloat = crossProject ? 0.18 : 0.08
      let ctrl = CGPoint(x: mid.x - dy * curveOffset, y: mid.y + dx * curveOffset)
      let heading = atan2(b.y - ctrl.y, b.x - ctrl.x)
      let tip = CGPoint(x: b.x - cos(heading) * targetRadius, y: b.y - sin(heading) * targetRadius)
      let highlighted = filterMode == .highlightCrossProject
      if zoomScale >= 1.3 && (crossProject || !highlighted || focused),
         max(a.x, ctrl.x, tip.x) >= bounds.minX, min(a.x, ctrl.x, tip.x) <= bounds.maxX,
         max(a.y, ctrl.y, tip.y) >= bounds.minY, min(a.y, ctrl.y, tip.y) <= bounds.maxY {
        var name = fade ? "본문 인용" : "블록 인용"
        if count > 1 { name += " ×\(count)" }
        edgeLabels.append((a, ctrl, tip, name, focused ? 2 : crossProject ? 1 : 0))
      }
      let accent = p.accent.withAlphaComponent(focused ? 0.98 : highlighted ? 0.92 : 0.72)
      context.saveGState()
      if crossProject {
        context.setStrokeColor(accent.cgColor)
        context.setLineWidth(focused ? 2.4 : highlighted ? 2.0 : 1.4)
      } else {
        let alpha: CGFloat = filterMode == .highlightCrossProject ? 0.06 : 0.20
        context.setStrokeColor(p.ink.withAlphaComponent(alpha).cgColor)
        context.setLineWidth(0.75)
      }
      context.move(to: a)
      context.addQuadCurve(to: tip, control: ctrl)
      let length = hypot(dx, dy)
      if fade, length > 0,
         let gradient = CGGradient(colorsSpace: nil,
                                   colors: [accent.withAlphaComponent(0).cgColor, accent.cgColor] as CFArray,
                                   locations: nil) {
        let stop = min(0.6, 28 / length)
        let end = CGPoint(x: a.x + dx * stop, y: a.y + dy * stop)
        context.saveGState()
        context.replacePathWithStrokedPath()
        context.clip()
        context.drawLinearGradient(gradient, start: a, end: end, options: .drawsAfterEndLocation)
        context.restoreGState()
      } else {
        context.strokePath()
      }
      if arrow {
        context.move(to: tip)
        for angle in [heading - 0.46, heading + 0.46] {
          context.addLine(to: CGPoint(x: tip.x - cos(angle) * 7, y: tip.y - sin(angle) * 7))
        }
        context.closePath()
        context.setFillColor(accent.cgColor)
        context.fillPath()
      }
      context.restoreGState()
    }

    for edge in graphData.edges {
      guard let src = nodeMap[edge.sourceID], let dst = nodeMap[edge.targetID] else { continue }
      drawEdge(from: worldToView(src.position), to: worldToView(dst.position), crossProject: edge.crossProject,
               focused: selectedNodeID == src.id || selectedNodeID == dst.id)
    }
    for edge in graphData.projectEdges {
      guard let source = areaGeometry[edge.source], let target = areaGeometry[edge.target] else { continue }
      let sourceNode = edge.sourceNodeID.flatMap { nodeMap[$0] }
      let targetNode = edge.targetNodeID.flatMap { nodeMap[$0] }
      let sourcePoint = sourceNode.map { worldToView($0.position) }
      let targetPoint = targetNode.map { worldToView($0.position) }
      let a = sourcePoint ?? source.boundary(toward: targetPoint ?? target.center)
      let b = targetPoint ?? target.boundary(toward: sourcePoint ?? source.center)
      let radius = targetNode.map { max(2.5, $0.radius * zoomScale) } ?? 0
      let focused = selectedNodeID.map { $0 == sourceNode?.id || $0 == targetNode?.id } ?? false
      drawEdge(from: a, to: b, crossProject: true, fade: sourceNode == nil, arrow: true,
               targetRadius: radius, focused: focused, count: edge.count)
    }

    for area in graphData.areas {
      guard let label = areaGeometry[area.profileID]?.labelPosition else { continue }
      let title = NSAttributedString(
        string: area.title,
        attributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                     .foregroundColor: p.secondaryInk, .strokeColor: p.paper, .strokeWidth: -14]
      )
      let origin = CGPoint(x: label.x - title.size().width / 2, y: label.y)
      reserve(CGRect(origin: origin, size: title.size()).insetBy(dx: -2, dy: -1))
      title.draw(at: origin)
    }

    // 3. Math-Block / Equation Nodes
    for node in nodes {
      let pt = worldToView(node.position)
      let r = max(2.5, node.radius * zoomScale)
      let isSelected = node.id == selectedNodeID
      context.saveGState()
      if isSelected {
        context.setStrokeColor(p.accent.cgColor)
        context.setLineWidth(2.0)
        context.strokeEllipse(in: CGRect(x: pt.x - r - 3.5, y: pt.y - r - 3.5, width: (r + 3.5) * 2, height: (r + 3.5) * 2))
      }
      let fill = (node.inDegree > 0 || isSelected) ? p.accent : p.secondaryInk.withAlphaComponent(0.65)
      context.setFillColor(fill.cgColor)
      context.fillEllipse(in: CGRect(x: pt.x - r, y: pt.y - r, width: r * 2, height: r * 2))
      context.restoreGState()

      // Semantic zoom labels: show high-inDegree nodes when zoomed out, more labels when zoomed in
      if isSelected || (zoomScale >= 1.35 && node.inDegree > 0) || node.inDegree >= 3 {
        let attr = NSAttributedString(
          string: node.title,
          attributes: [.font: NSFont.systemFont(ofSize: 10, weight: isSelected ? .semibold : .regular), .foregroundColor: p.ink]
        )
        if !place(attr, at: CGPoint(x: pt.x + r + 4, y: pt.y - 6)) {
          _ = place(attr, at: CGPoint(x: pt.x - r - 4 - attr.size().width, y: pt.y - 6))
        }
      }
    }
    for edge in edgeLabels.sorted(by: { $0.priority > $1.priority }) {
      let title = NSAttributedString(string: edge.name, attributes: [
        .font: NSFont.systemFont(ofSize: 11), .foregroundColor: p.ink,
        .strokeColor: p.paper, .strokeWidth: -12
      ])
      let size = title.size()
      for t: CGFloat in [0.5, 0.35, 0.65] {
        let u = 1-t
        let x = u*u*edge.start.x + 2*u*t*edge.control.x + t*t*edge.tip.x - size.width/2
        let y = u*u*edge.start.y + 2*u*t*edge.control.y + t*t*edge.tip.y
        if place(title, at: CGPoint(x: x, y: y-size.height-2)) ||
           place(title, at: CGPoint(x: x, y: y+2)) { break }
      }
    }
  }
}
