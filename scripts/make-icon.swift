import AppKit
import CoreGraphics

// Usage: swift make-icon.swift <outPng> [--fullbleed]
let args = CommandLine.arguments
let outPng = args.count > 1 ? args[1] : "Bridge-1024.png"
let fullBleed = args.contains("--fullbleed")

let size = 1024
let fSize = CGFloat(size)
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
  data: nil,
  width: size,
  height: size,
  bitsPerComponent: 8,
  bytesPerRow: 0,
  space: colorSpace,
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
  fatalError("Failed to create CGContext")
}

ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)
ctx.interpolationQuality = .high

let inset: CGFloat = fullBleed ? 0 : 100
let rect = CGRect(x: inset, y: inset, width: fSize - inset * 2, height: fSize - inset * 2)
let cornerRadius: CGFloat = fullBleed ? 0 : 196
let bgPath = fullBleed
  ? CGPath(rect: rect, transform: nil)
  : CGPath(roundedRect: rect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)

// Outer soft elevation shadow (macOS Dock icon only)
if !fullBleed {
  ctx.saveGState()
  ctx.setShadow(
    offset: CGSize(width: 0, height: -18),
    blur: 36,
    color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.34)
  )
  ctx.addPath(bgPath)
  ctx.setFillColor(CGColor(red: 0.08, green: 0.075, blue: 0.07, alpha: 1))
  ctx.fillPath()
  ctx.restoreGState()
}

ctx.saveGState()
ctx.addPath(bgPath)
ctx.clip()

// 1. Deep matte obsidian-stone studio gradient
let plateGrad = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 0.165, green: 0.155, blue: 0.145, alpha: 1.0),
    CGColor(red: 0.102, green: 0.095, blue: 0.089, alpha: 1.0),
    CGColor(red: 0.072, green: 0.068, blue: 0.065, alpha: 1.0),
  ] as CFArray,
  locations: [0.0, 0.52, 1.0]
)!
ctx.drawLinearGradient(
  plateGrad,
  start: CGPoint(x: 512, y: rect.maxY),
  end: CGPoint(x: 512, y: rect.minY),
  options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
)

// 2. Clean ambient atmospheric glow (startRadius: 0 so zero center artifact!)
let leftGlow = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 0.49, green: 0.42, blue: 0.96, alpha: 0.24),
    CGColor(red: 0.49, green: 0.42, blue: 0.96, alpha: 0.0),
  ] as CFArray,
  locations: [0.0, 1.0]
)!
ctx.drawRadialGradient(
  leftGlow,
  startCenter: CGPoint(x: 340, y: 420),
  startRadius: 0,
  endCenter: CGPoint(x: 340, y: 420),
  endRadius: 360,
  options: [.drawsAfterEndLocation]
)

let rightGlow = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 0.89, green: 0.46, blue: 0.30, alpha: 0.26),
    CGColor(red: 0.89, green: 0.46, blue: 0.30, alpha: 0.0),
  ] as CFArray,
  locations: [0.0, 1.0]
)!
ctx.drawRadialGradient(
  rightGlow,
  startCenter: CGPoint(x: 684, y: 580),
  startRadius: 0,
  endCenter: CGPoint(x: 684, y: 580),
  endRadius: 370,
  options: [.drawsAfterEndLocation]
)

// Delicate top glass sheen
let topSheen = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 1.0, green: 0.98, blue: 0.94, alpha: 0.09),
    CGColor(red: 1.0, green: 0.98, blue: 0.94, alpha: 0.0),
  ] as CFArray,
  locations: [0.0, 1.0]
)!
ctx.drawLinearGradient(
  topSheen,
  start: CGPoint(x: 512, y: rect.maxY),
  end: CGPoint(x: 512, y: rect.maxY - rect.height * 0.28),
  options: []
)

// Scale mark cleanly for macOS vs iOS full-bleed
let markScale: CGFloat = fullBleed ? 1.08 : 0.96
ctx.saveGState()
ctx.translateBy(x: 512, y: 512)
ctx.scaleBy(x: markScale, y: markScale)
ctx.translateBy(x: -512, y: -512)

// 3. Sculptural Interlocking Dual-Ribbon Bridge Mark
// Lower sweeping arc (Neon indigo-violet -> luminous periwinkle)
let lowerArc = CGMutablePath()
lowerArc.move(to: CGPoint(x: 244, y: 404))
lowerArc.addCurve(
  to: CGPoint(x: 780, y: 404),
  control1: CGPoint(x: 376, y: 650),
  control2: CGPoint(x: 648, y: 650)
)
let strokedLower = lowerArc.copy(
  strokingWithWidth: 94,
  lineCap: .round,
  lineJoin: .round,
  miterLimit: 10
)

// Draw lower arc shadow
ctx.saveGState()
ctx.setShadow(
  offset: CGSize(width: 0, height: -18),
  blur: 32,
  color: CGColor(red: 0.02, green: 0.02, blue: 0.05, alpha: 0.55)
)
ctx.addPath(strokedLower)
ctx.setFillColor(CGColor(red: 0.48, green: 0.41, blue: 0.94, alpha: 1.0))
ctx.fillPath()
ctx.restoreGState()

// Fill lower arc with silky indigo-violet gradient
ctx.saveGState()
ctx.addPath(strokedLower)
ctx.clip()
let lowerGrad = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 0.42, green: 0.35, blue: 0.91, alpha: 1.0),
    CGColor(red: 0.63, green: 0.56, blue: 0.99, alpha: 1.0),
    CGColor(red: 0.46, green: 0.39, blue: 0.93, alpha: 1.0),
  ] as CFArray,
  locations: [0.0, 0.5, 1.0]
)!
ctx.drawLinearGradient(
  lowerGrad,
  start: CGPoint(x: 190, y: 380),
  end: CGPoint(x: 834, y: 580),
  options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
)
ctx.restoreGState()

// Upper sweeping counter-arc (Claude terracotta -> warm golden coral) interlocking cleanly above
let upperArc = CGMutablePath()
upperArc.move(to: CGPoint(x: 244, y: 620))
upperArc.addCurve(
  to: CGPoint(x: 780, y: 620),
  control1: CGPoint(x: 376, y: 374),
  control2: CGPoint(x: 648, y: 374)
)
let strokedUpper = upperArc.copy(
  strokingWithWidth: 94,
  lineCap: .round,
  lineJoin: .round,
  miterLimit: 10
)

// Draw upper arc with warm sculptural shadow
ctx.saveGState()
ctx.setShadow(
  offset: CGSize(width: 0, height: -16),
  blur: 32,
  color: CGColor(red: 0.05, green: 0.02, blue: 0.01, alpha: 0.52)
)
ctx.addPath(strokedUpper)
ctx.setFillColor(CGColor(red: 0.89, green: 0.47, blue: 0.32, alpha: 1.0))
ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(strokedUpper)
ctx.clip()
let upperGrad = CGGradient(
  colorsSpace: colorSpace,
  colors: [
    CGColor(red: 0.84, green: 0.41, blue: 0.27, alpha: 1.0),
    CGColor(red: 0.96, green: 0.62, blue: 0.46, alpha: 1.0),
    CGColor(red: 0.88, green: 0.45, blue: 0.31, alpha: 1.0),
  ] as CFArray,
  locations: [0.0, 0.48, 1.0]
)!
ctx.drawLinearGradient(
  upperGrad,
  start: CGPoint(x: 190, y: 650),
  end: CGPoint(x: 834, y: 420),
  options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
)
ctx.restoreGState()

// True weave illusion: overlay the left half of lowerArc on top of upperArc so the two ribbons interlock!
ctx.saveGState()
ctx.clip(to: CGRect(x: 0, y: 0, width: 512, height: 1024))
ctx.saveGState()
ctx.setShadow(
  offset: CGSize(width: 10, height: -10),
  blur: 24,
  color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.45)
)
ctx.addPath(strokedLower)
ctx.setFillColor(CGColor(red: 0.53, green: 0.46, blue: 0.96, alpha: 1.0))
ctx.fillPath()
ctx.restoreGState()

ctx.addPath(strokedLower)
ctx.clip()
ctx.drawLinearGradient(
  lowerGrad,
  start: CGPoint(x: 190, y: 380),
  end: CGPoint(x: 834, y: 580),
  options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
)
ctx.restoreGState()

// Luminous warm-ivory keystone spark at the exact geometric center of the bridge weave
let sparkPath = CGMutablePath()
let cx: CGFloat = 512
let cy: CGFloat = 512
let rx: CGFloat = 34
let ry: CGFloat = 34
sparkPath.move(to: CGPoint(x: cx, y: cy + ry))
sparkPath.addQuadCurve(to: CGPoint(x: cx + rx, y: cy), control: CGPoint(x: cx + 6, y: cy + 6))
sparkPath.addQuadCurve(to: CGPoint(x: cx, y: cy - ry), control: CGPoint(x: cx + 6, y: cy - 6))
sparkPath.addQuadCurve(to: CGPoint(x: cx - rx, y: cy), control: CGPoint(x: cx - 6, y: cy - 6))
sparkPath.addQuadCurve(to: CGPoint(x: cx, y: cy + ry), control: CGPoint(x: cx - 6, y: cy + 6))
sparkPath.closeSubpath()

ctx.saveGState()
ctx.setShadow(
  offset: .zero,
  blur: 20,
  color: CGColor(red: 1.0, green: 0.96, blue: 0.90, alpha: 0.85)
)
ctx.addPath(sparkPath)
ctx.setFillColor(CGColor(red: 0.99, green: 0.97, blue: 0.94, alpha: 0.98))
ctx.fillPath()
ctx.restoreGState()

ctx.restoreGState() // end scale transform

// Crisp hairline bevel around macOS squircle
if !fullBleed {
  ctx.addPath(bgPath)
  ctx.setStrokeColor(CGColor(red: 1.0, green: 0.97, blue: 0.92, alpha: 0.14))
  ctx.setLineWidth(5)
  ctx.strokePath()
}

ctx.restoreGState() // end clip

guard let cgImg = ctx.makeImage() else {
  fatalError("Failed to create CGImage")
}
let rep = NSBitmapImageRep(cgImage: cgImg)
guard let pngData = rep.representation(using: .png, properties: [:]) else {
  fatalError("Failed to encode PNG")
}
try pngData.write(to: URL(fileURLWithPath: outPng))
print("Wrote icon PNG to \(outPng)")
