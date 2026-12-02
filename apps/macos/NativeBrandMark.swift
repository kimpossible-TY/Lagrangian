import AppKit

/// Exact adapter of svg.reader-logo-mark (240 × 220), never a replacement drawing.
enum NativeBrandMark {
    enum Phase: String, CaseIterable { case idle, busy, reconnecting, offline, error, held, completed }
    struct Stroke {
        let width: CGFloat
        let opacity: CGFloat
        let dash: [CGFloat] // SVG pathLength=100 units.
    }
    struct Layers {
        let base: Stroke
        let halo: Stroke?
        let beam: Stroke?
        let color: NSColor
    }
    static let viewBox = NSSize(width: 240, height: 220)
    static let path: CGPath = {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 31, y: 29))
        path.addCurve(to: CGPoint(x: 75, y: 48), control1: CGPoint(x: 48, y: 45), control2: CGPoint(x: 63, y: 53))
        path.addCurve(to: CGPoint(x: 93, y: 20), control1: CGPoint(x: 85, y: 45), control2: CGPoint(x: 88, y: 30))
        path.addCurve(to: CGPoint(x: 108, y: 17), control1: CGPoint(x: 97, y: 12), control2: CGPoint(x: 105, y: 10))
        path.addCurve(to: CGPoint(x: 91, y: 44), control1: CGPoint(x: 112, y: 26), control2: CGPoint(x: 103, y: 38))
        path.addCurve(to: CGPoint(x: 78, y: 60), control1: CGPoint(x: 83, y: 48), control2: CGPoint(x: 79, y: 49))
        path.addCurve(to: CGPoint(x: 67, y: 160), control1: CGPoint(x: 76, y: 100), control2: CGPoint(x: 78, y: 137))
        path.addCurve(to: CGPoint(x: 34, y: 201), control1: CGPoint(x: 59, y: 180), control2: CGPoint(x: 45, y: 199))
        path.addCurve(to: CGPoint(x: 23, y: 174), control1: CGPoint(x: 19, y: 204), control2: CGPoint(x: 16, y: 187))
        path.addCurve(to: CGPoint(x: 66, y: 169), control1: CGPoint(x: 32, y: 158), control2: CGPoint(x: 51, y: 163))
        path.addCurve(to: CGPoint(x: 145, y: 201), control1: CGPoint(x: 91, y: 181), control2: CGPoint(x: 113, y: 200))
        path.addCurve(to: CGPoint(x: 215, y: 164), control1: CGPoint(x: 183, y: 204), control2: CGPoint(x: 211, y: 189))
        path.addCurve(to: CGPoint(x: 198, y: 141), control1: CGPoint(x: 219, y: 146), control2: CGPoint(x: 208, y: 137))
        path.addCurve(to: CGPoint(x: 196, y: 153), control1: CGPoint(x: 190, y: 144), control2: CGPoint(x: 191, y: 151))
        return path
    }()

    // Numerical arc length only converts SVG pathLength dash units to CG points.
    // Geometry itself always uses the original cubic curves above.
    static let length: CGFloat = {
        var previous = CGPoint.zero, total: CGFloat = 0
        path.applyWithBlock { pointer in
            let element = pointer.pointee
            if element.type == .moveToPoint { previous = element.points[0] }
            else if element.type == .addCurveToPoint {
                let start = previous, a = element.points[0], b = element.points[1], end = element.points[2]
                for step in 1...256 {
                    let t = CGFloat(step) / 256, u = 1 - t
                    let point = CGPoint(x: u*u*u*start.x + 3*u*u*t*a.x + 3*u*t*t*b.x + t*t*t*end.x,
                                        y: u*u*u*start.y + 3*u*u*t*a.y + 3*u*t*t*b.y + t*t*t*end.y)
                    total += hypot(point.x - previous.x, point.y - previous.y); previous = point
                }
            }
        }
        return total
    }()

    static func layers(phase: Phase, preferences: NativeAppDesign.Preferences) -> Layers {
        let p = NativeAppDesign.palette(preferences)
        let busy = phase == .busy
        let strong = preferences.increasedContrast || preferences.reduceTransparency
        let base = Stroke(width: 11, opacity: strong || preferences.reduceMotion ? 1 : (busy ? 0.62 : (phase == .offline ? 0.5 : 0.9)),
                          dash: phase == .offline || phase == .reconnecting ? [5, 3] : [])
        return Layers(base: base,
                      halo: busy && !preferences.reduceMotion && !strong ? Stroke(width: 15, opacity: 0.3, dash: [8, 92]) : nil,
                      beam: busy && !preferences.reduceMotion ? Stroke(width: 8, opacity: 1, dash: [8, 92]) : nil,
                      color: phase == .error ? p.error : (phase == .held ? p.warning : (busy || phase == .completed ? p.accent : p.ink)))
    }
    /// Uniform fit, centered letterboxing, no crop/stretch; callers should give ≥24pt.
    static func transform(in rect: NSRect) -> CGAffineTransform {
        guard rect.width.isFinite, rect.height.isFinite, rect.minX.isFinite, rect.minY.isFinite,
              rect.width > 0, rect.height > 0 else { return CGAffineTransform(scaleX: 0, y: 0) }
        let scale = min(rect.width / viewBox.width, rect.height / viewBox.height)
        return CGAffineTransform(a: scale, b: 0, c: 0, d: scale,
                                 tx: rect.midX - viewBox.width * scale / 2, ty: rect.midY - viewBox.height * scale / 2)
    }
    static func draw(in rect: NSRect, context: CGContext, phase: Phase, preferences: NativeAppDesign.Preferences) {
        let layers = layers(phase: phase, preferences: preferences)
        context.saveGState(); defer { context.restoreGState() }
        context.concatenate(transform(in: rect))
        context.setLineCap(.round); context.setLineJoin(.round)
        // Original order: base, halo, beam. No blur/timers; static native low-motion treatment.
        for stroke in [layers.base, layers.halo, layers.beam].compactMap({ $0 }) {
            context.setStrokeColor(layers.color.withAlphaComponent(stroke.opacity).cgColor)
            context.setLineWidth(stroke.width)
            context.setLineDash(phase: 0, lengths: stroke.dash.map { $0 * length / 100 })
            context.addPath(path); context.strokePath()
        }
    }
    static func orbitalDialImage(pointSize: CGFloat = 20, preferences: NativeAppDesign.Preferences) -> NSImage {
        let palette = NativeAppDesign.palette(preferences)
        return NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState(); defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 24, y: rect.height / 24)
            context.setStrokeColor(palette.ink.cgColor)
            context.setLineWidth(1.6)
            context.strokeEllipse(in: CGRect(x: 4.5, y: 4.5, width: 15, height: 15))
            context.saveGState()
            context.translateBy(x: 12, y: 12); context.rotate(by: -38 * .pi / 180)
            context.setLineWidth(1.5)
            context.strokeEllipse(in: CGRect(x: -10.2, y: -4.4, width: 20.4, height: 8.8))
            context.restoreGState()
            context.setFillColor(palette.ink.cgColor)
            context.fillEllipse(in: CGRect(x: 18.45, y: 4.15, width: 3.1, height: 3.1))
            context.setFillColor(palette.accent.cgColor); context.setLineWidth(1.25)
            context.addEllipse(in: CGRect(x: 13.4, y: 12.9, width: 4, height: 4))
            context.drawPath(using: .fillStroke)
            return true
        }
    }
    static func searchLoupeImage(pointSize: CGFloat = 20, active: Bool = false, preferences: NativeAppDesign.Preferences) -> NSImage {
        let palette = NativeAppDesign.palette(preferences)
        return NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState(); defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 24, y: rect.height / 24)
            context.setLineCap(.round); context.setLineJoin(.round)
            let primary = active ? palette.accent : palette.ink
            context.setStrokeColor(primary.cgColor)
            context.setLineWidth(1.5)
            context.strokeEllipse(in: CGRect(x: 4.4, y: 4.4, width: 12.0, height: 12.0))
            context.move(to: CGPoint(x: 14.9, y: 14.9))
            context.addLine(to: CGPoint(x: 19.9, y: 19.9))
            context.strokePath()
            context.setStrokeColor(palette.accent.cgColor)
            context.setLineWidth(1.35)
            context.addArc(center: CGPoint(x: 10.4, y: 10.4), radius: 3.4,
                           startAngle: -.pi * 0.82, endAngle: -.pi * 0.34, clockwise: false)
            context.strokePath()
            return true
        }
    }
    static func constellationGraphImage(pointSize: CGFloat = 20, active: Bool = false, preferences: NativeAppDesign.Preferences) -> NSImage {
        let palette = NativeAppDesign.palette(preferences)
        return NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState(); defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 24, y: rect.height / 24)
            context.setLineCap(.round); context.setLineJoin(.round)
            let hub = CGPoint(x: 12.2, y: 12.4)
            let satellites = [
                CGPoint(x: 5.8, y: 6.4),
                CGPoint(x: 18.2, y: 5.8),
                CGPoint(x: 6.6, y: 18.0),
                CGPoint(x: 18.4, y: 17.6),
            ]
            let strokeColor = active ? palette.accent : palette.ink
            context.setStrokeColor(strokeColor.withAlphaComponent(0.78).cgColor)
            context.setLineWidth(1.4)
            for node in satellites {
                context.move(to: hub); context.addLine(to: node)
            }
            context.move(to: satellites[0]); context.addLine(to: satellites[1])
            context.strokePath()
            for node in satellites {
                let r: CGFloat = 2.0
                context.setFillColor(palette.panel.cgColor)
                context.setStrokeColor(strokeColor.cgColor)
                context.setLineWidth(1.4)
                context.addEllipse(in: CGRect(x: node.x - r, y: node.y - r, width: r * 2, height: r * 2))
                context.drawPath(using: .fillStroke)
            }
            let hr: CGFloat = 2.6
            context.setFillColor(palette.accent.cgColor)
            context.setStrokeColor(strokeColor.cgColor)
            context.setLineWidth(1.3)
            context.addEllipse(in: CGRect(x: hub.x - hr, y: hub.y - hr, width: hr * 2, height: hr * 2))
            context.drawPath(using: .fillStroke)
            return true
        }
    }
    static func vernierSliderImage(pointSize: CGFloat = 20, active: Bool = false, preferences: NativeAppDesign.Preferences) -> NSImage {
        let palette = NativeAppDesign.palette(preferences)
        return NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState(); defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 24, y: rect.height / 24)
            context.setLineCap(.round); context.setLineJoin(.round)
            let trackColor = active ? palette.accent : palette.ink
            context.setStrokeColor(trackColor.cgColor)
            context.setLineWidth(1.5)
            // Upper calibrated track
            context.move(to: CGPoint(x: 4.0, y: 8.2)); context.addLine(to: CGPoint(x: 6.8, y: 8.2))
            context.move(to: CGPoint(x: 11.6, y: 8.2)); context.addLine(to: CGPoint(x: 20.0, y: 8.2))
            // Lower calibrated track
            context.move(to: CGPoint(x: 4.0, y: 15.8)); context.addLine(to: CGPoint(x: 12.6, y: 15.8))
            context.move(to: CGPoint(x: 17.4, y: 15.8)); context.addLine(to: CGPoint(x: 20.0, y: 15.8))
            context.strokePath()
            // Subtle vernier reference ticks
            context.setStrokeColor(trackColor.withAlphaComponent(0.45).cgColor)
            context.setLineWidth(1.1)
            for tickX: CGFloat in [14.8, 17.4] {
                context.move(to: CGPoint(x: tickX, y: 6.9)); context.addLine(to: CGPoint(x: tickX, y: 9.5))
            }
            for tickX: CGFloat in [6.8, 9.4] {
                context.move(to: CGPoint(x: tickX, y: 14.5)); context.addLine(to: CGPoint(x: tickX, y: 17.1))
            }
            context.strokePath()
            // Upper phase node (hollow panel fill, accent/ink stroke)
            context.setFillColor(palette.panel.cgColor)
            context.setStrokeColor(active ? palette.accent.cgColor : palette.ink.cgColor)
            context.setLineWidth(1.5)
            context.addEllipse(in: CGRect(x: 6.8, y: 5.8, width: 4.8, height: 4.8))
            context.drawPath(using: .fillStroke)
            // Lower phase node (accent fill)
            context.setFillColor(palette.accent.cgColor)
            context.setStrokeColor(trackColor.cgColor)
            context.setLineWidth(1.3)
            context.addEllipse(in: CGRect(x: 12.6, y: 13.4, width: 4.8, height: 4.8))
            context.drawPath(using: .fillStroke)
            return true
        }
    }
    static func pdfFolioImage(pointSize: CGFloat = 20, preferences: NativeAppDesign.Preferences) -> NSImage {
        let palette = NativeAppDesign.palette(preferences)
        return NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState(); defer { context.restoreGState() }
            context.translateBy(x: rect.minX, y: rect.minY)
            context.scaleBy(x: rect.width / 24, y: rect.height / 24)
            context.setLineCap(.round); context.setLineJoin(.round)
            // Folded page silhouette
            let page = CGMutablePath()
            page.move(to: CGPoint(x: 5.2, y: 3.4))
            page.addLine(to: CGPoint(x: 13.8, y: 3.4))
            page.addLine(to: CGPoint(x: 18.8, y: 8.4))
            page.addLine(to: CGPoint(x: 18.8, y: 20.6))
            page.addLine(to: CGPoint(x: 5.2, y: 20.6))
            page.closeSubpath()
            context.setFillColor(palette.panel.cgColor)
            context.setStrokeColor(palette.ink.cgColor)
            context.setLineWidth(1.5)
            context.addPath(page)
            context.drawPath(using: .fillStroke)
            // Dog-ear fold crease
            context.move(to: CGPoint(x: 13.8, y: 3.4))
            context.addLine(to: CGPoint(x: 13.8, y: 8.4))
            context.addLine(to: CGPoint(x: 18.8, y: 8.4))
            context.strokePath()
            // Subtle integral glyph ∫ in accent
            let integral = CGMutablePath()
            integral.move(to: CGPoint(x: 10.6, y: 10.6))
            integral.addCurve(to: CGPoint(x: 9.3, y: 14.0), control1: CGPoint(x: 9.4, y: 10.6), control2: CGPoint(x: 9.5, y: 12.4))
            integral.addCurve(to: CGPoint(x: 8.0, y: 17.4), control1: CGPoint(x: 9.1, y: 15.6), control2: CGPoint(x: 9.2, y: 17.4))
            context.setStrokeColor(palette.accent.cgColor)
            context.setLineWidth(1.45)
            context.addPath(integral)
            context.strokePath()
            // Subtle equivalence triple bar ≡
            context.setStrokeColor(palette.ink.withAlphaComponent(0.85).cgColor)
            context.setLineWidth(1.25)
            for y: CGFloat in [12.1, 14.1, 16.1] {
                context.move(to: CGPoint(x: 12.2, y: y))
                context.addLine(to: CGPoint(x: 16.0, y: y))
            }
            context.strokePath()
            return true
        }
    }
    /// Monochrome menu-bar adapter of the canonical path. AppKit supplies its tint.
    static func statusImage(phase: Phase) -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState()
            context.concatenate(transform(in: rect.insetBy(dx: 1, dy: 1)))
            context.setStrokeColor(NSColor.black.cgColor)
            context.setLineWidth(11); context.setLineCap(.round); context.setLineJoin(.round)
            context.setLineDash(phase: 0, lengths: (phase == .offline || phase == .reconnecting ? [5, 3] :
                (phase == .busy ? [18, 6] : [])).map { CGFloat($0) * length / 100 })
            context.addPath(path); context.strokePath()
            context.restoreGState()
            NSColor.black.setFill()
            if phase == .completed {
                NSBezierPath(ovalIn: NSRect(x: 14, y: 14, width: 3, height: 3)).fill()
            } else if phase == .error {
                NSRect(x: 15, y: 10, width: 2, height: 4).fill()
                NSBezierPath(ovalIn: NSRect(x: 15, y: 15, width: 2, height: 2)).fill()
            } else if phase == .held {
                NSRect(x: 13, y: 12, width: 1, height: 5).fill()
                NSRect(x: 16, y: 12, width: 1, height: 5).fill()
            }
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "Lagrangian"
        return image
    }
}

final class NativeBrandMarkView: NSView {
    var phase: NativeBrandMark.Phase = .idle { didSet { needsDisplay = true } }
    var showsRunningIndicator = false { didSet { needsDisplay = true } }
    var preferencesOverride: NativeAppDesign.Preferences? { didSet { needsDisplay = true } }
    private var observation: NativeDesignObservation?
    override var isFlipped: Bool { true }
    override var intrinsicContentSize: NSSize { NSSize(width: 44, height: 41) }
    override init(frame: NSRect) { super.init(frame: frame); configure() }
    required init?(coder: NSCoder) { super.init(coder: coder); configure() }
    private func configure() {
        setAccessibilityElement(true); setAccessibilityRole(.image); setAccessibilityLabel("Lagrangian")
        observation = NativeDesignObservation(view: self)
    }
    override func accessibilityValue() -> Any? { phase.rawValue }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        NativeBrandMark.draw(in: bounds, context: context, phase: phase,
                             preferences: preferencesOverride ?? .current(appearance: effectiveAppearance))
        if showsRunningIndicator {
            NativeAppDesign.sage(preferencesOverride ?? .current(appearance: effectiveAppearance)).setFill()
            NSBezierPath(ovalIn: NSRect(x: bounds.maxX - 6, y: bounds.maxY - 6, width: 6, height: 6)).fill()
        }
    }
}

/// Reader-only interaction adapter. Home continues to use NativeBrandMarkView.
final class NativeBrandMarkControl: NSControl {
    var onOpenHome: (() -> Void)?
    var onRefresh: (() -> Void)?
    var statusText = "준비됨" { didSet { statusLabel.stringValue = statusText } }
    var isOfflineRecoveryCopy = false { didSet { refreshButton.isEnabled = !isOfflineRecoveryCopy } }
    var phase: NativeBrandMark.Phase = .idle { didSet { mark.phase = phase; needsDisplay = true } }
    var preferencesOverride: NativeAppDesign.Preferences? {
        didSet {
            mark.preferencesOverride = preferencesOverride
            (statusPopover.contentViewController?.view as? NativeDesignSurface)?.preferencesOverride = preferencesOverride
            needsDisplay = true
        }
    }
    var preferences: NativeAppDesign.Preferences { preferencesOverride ?? .current(appearance: effectiveAppearance) }
    let mark = NativeBrandMarkView(frame: .zero)
    let statusPopover = NSPopover()
    private let statusLabel = NSTextField(labelWithString: "준비됨")
    private let refreshButton = NativeDesignButton(title: "새로고침 (⌘R)", target: nil, action: nil)
    private let ring = CAShapeLayer()
    private var holdTimer: Timer?
    private var origin: NSPoint?
    private var started: TimeInterval = 0
    private var maximumMovement: CGFloat = 0
    private var completedGesture = false
    private var translation: CGFloat = 0
    private var observation: NativeDesignObservation?
    override var intrinsicContentSize: NSSize { NSSize(width: 40, height: 32) }
    override var acceptsFirstResponder: Bool { true }
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true; layer?.masksToBounds = false
        mark.wantsLayer = true; mark.setAccessibilityElement(false)
        addSubview(mark); layer?.addSublayer(ring)
        ring.fillColor = NSColor.clear.cgColor; ring.lineWidth = 1.5; ring.isHidden = true
        setAccessibilityRole(.button); setAccessibilityLabel("Lagrangian 상태 및 홈")
        let surface = NativeDesignSurface(frame: NSRect(x: 0, y: 0, width: 250, height: 126))
        surface.role = .floating
        let home = NativeDesignButton(title: "홈으로 이동 (⌘0)", target: self, action: #selector(openHome))
        refreshButton.target = self; refreshButton.action = #selector(refresh)
        statusLabel.frame = NSRect(x: 16, y: 94, width: 218, height: 20)
        home.frame = NSRect(x: 12, y: 50, width: 226, height: 32)
        refreshButton.frame = NSRect(x: 12, y: 12, width: 226, height: 32)
        [statusLabel, home, refreshButton].forEach { surface.addSubview($0) }
        let controller = NSViewController(); controller.view = surface
        statusPopover.contentViewController = controller; statusPopover.behavior = .transient
        observation = NativeDesignObservation(view: self)
    }
    required init?(coder: NSCoder) { nil }
    deinit { holdTimer?.invalidate() }
    override func layout() {
        super.layout()
        mark.frame = NSRect(x: bounds.midX - 14, y: bounds.midY - 13, width: 28, height: 26)
        ring.path = CGPath(ellipseIn: NSRect(x: bounds.midX - 17, y: bounds.midY - 17, width: 34, height: 34), transform: nil)
    }
    override func hitTest(_ point: NSPoint) -> NSView? {
        bounds.contains(convert(point, from: superview)) && !isHidden ? self : nil
    }
    override var isEnabled: Bool { didSet { if !isEnabled { resetPress() } } }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance(); needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        let p = NativeAppDesign.palette(preferences)
        ring.strokeColor = p.accent.cgColor
        statusLabel.textColor = p.ink
        if translation > 0 {
            let image = NSImage(systemSymbolName: "house.fill", accessibilityDescription: nil)
            image?.draw(in: NSRect(x: 1, y: bounds.midY - 7, width: 14, height: 14), from: .zero,
                        operation: .sourceOver, fraction: min(1, translation / 16))
        }
        let color = phase == .error ? p.error : (phase == .offline || phase == .held ? p.warning : p.sage)
        color.setFill(); NSBezierPath(ovalIn: NSRect(x: bounds.maxX - 7, y: 2, width: 5, height: 5)).fill()
    }
    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        window?.makeFirstResponder(self)
        beginPress(at: convert(event.locationInWindow, from: nil), timestamp: event.timestamp)
    }
    func beginPress(at point: NSPoint, timestamp: TimeInterval) {
        resetPress(); origin = point; started = timestamp; maximumMovement = 0; completedGesture = false
        ring.isHidden = false; ring.strokeEnd = preferences.reduceMotion ? 1 : 0
        if !preferences.reduceMotion {
            mark.layer?.setAffineTransform(CGAffineTransform(scaleX: 0.95, y: 0.95))
            let progress = CABasicAnimation(keyPath: "strokeEnd")
            progress.fromValue = 0; progress.toValue = 1; progress.duration = 0.5
            ring.add(progress, forKey: "hold")
        }
        let timer = Timer(timeInterval: 0.5, repeats: false) { [weak self] _ in self?.completeHold() }
        holdTimer = timer; RunLoop.main.add(timer, forMode: .common)
    }
    func completeHold() {
        guard origin != nil, maximumMovement <= 10, !completedGesture else { return }
        completedGesture = true; ring.strokeEnd = 1
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .default)
        onOpenHome?(); resetPress()
    }
    override func mouseDragged(with event: NSEvent) { dragPress(to: convert(event.locationInWindow, from: nil)) }
    func dragPress(to point: NSPoint) {
        guard let origin, !completedGesture else { return }
        let dx = point.x - origin.x, dy = point.y - origin.y
        maximumMovement = max(maximumMovement, hypot(dx, dy))
        if maximumMovement > 10 { holdTimer?.invalidate(); ring.isHidden = true; ring.removeAllAnimations() }
        translation = max(0, min(24, dx))
        mark.layer?.setAffineTransform(CGAffineTransform(translationX: translation, y: 0)); needsDisplay = true
        if dx >= min(48, 0.4 * bounds.width), abs(dx) > 2 * abs(dy) {
            completedGesture = true
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .default)
            onOpenHome?(); resetPress()
        }
    }
    override func mouseUp(with event: NSEvent) {
        if let origin {
            let point = convert(event.locationInWindow, from: nil)
            maximumMovement = max(maximumMovement, hypot(point.x - origin.x, point.y - origin.y))
        }
        let tap = isEnabled && origin != nil && !completedGesture && maximumMovement <= 10 && event.timestamp - started < 0.5
        resetPress(animated: true)
        if tap { toggleStatus() }
    }
    private func resetPress(animated: Bool = false) {
        let previousTranslation = translation
        holdTimer?.invalidate(); holdTimer = nil; origin = nil
        ring.isHidden = true; ring.removeAllAnimations(); translation = 0
        mark.layer?.removeAnimation(forKey: "return")
        mark.layer?.setAffineTransform(.identity); needsDisplay = true
        if animated, previousTranslation > 0, !preferences.reduceMotion {
            let spring = CASpringAnimation(keyPath: "transform.translation.x")
            spring.stiffness = 380; spring.damping = 28; spring.mass = 0.85
            spring.fromValue = previousTranslation; spring.toValue = 0; spring.duration = spring.settlingDuration
            mark.layer?.add(spring, forKey: "return")
        }
    }
    override func cancelOperation(_ sender: Any?) { resetPress(); statusPopover.performClose(sender) }
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); if window == nil { resetPress(); statusPopover.performClose(nil) } }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 36 && event.modifierFlags.intersection([.shift, .command, .option, .control]) == .shift { refresh() }
        else if event.keyCode == 36 || event.keyCode == 49 { toggleStatus() }
        else { super.keyDown(with: event) }
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityPerformPress() -> Bool { guard isEnabled else { return false }; toggleStatus(); return true }
    func toggleStatus() {
        guard isEnabled else { return }
        if statusPopover.isShown { statusPopover.performClose(nil) }
        else if window != nil { statusPopover.show(relativeTo: bounds, of: self, preferredEdge: .minY) }
    }
    @objc private func openHome() { statusPopover.performClose(nil); onOpenHome?() }
    @objc private func refresh() { guard isEnabled, !isOfflineRecoveryCopy else { return }; onRefresh?() }
}
