// usage: swift sheet.swift <out.jpg> <cols> <thumb-w> <h/w ratio> <img...>
// Contact sheet via ImageIO/CoreGraphics (no browser). Images aspect-fit, bottom-aligned, captioned by basename. Reads AVIF/JPEG/PNG/WebP.
import Foundation
import CoreGraphics
import ImageIO
import CoreText
import UniformTypeIdentifiers
let a = CommandLine.arguments
let out = a[1], cols = Int(a[2])!, tw = Int(a[3])!, ratio = Double(a[4])!, imgs = Array(a[5...])
let th = Int(Double(tw)*ratio), cap = 16, gap = 6
let rows = (imgs.count + cols - 1)/cols
let W = cols*(tw+gap)+gap, H = rows*(th+cap+gap)+gap
let cs = CGColorSpaceCreateDeviceRGB()
let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.setFillColor(CGColor(red: 0.2, green: 0.2, blue: 0.2, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
let font = CTFontCreateWithName("Helvetica" as CFString, 11, nil)
for (i,p) in imgs.enumerated() {
  let c = i % cols, r = i / cols
  let x = gap + c*(tw+gap), yTop = gap + r*(th+cap+gap)
  let cellY = H - yTop - th  // CG origin bottom-left
  ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1)); ctx.fill(CGRect(x: x, y: cellY, width: tw, height: th))
  let opts = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: max(tw, th)*2, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary
  if let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: p) as CFURL, nil), let im = CGImageSourceCreateThumbnailAtIndex(src, 0, opts) {
    let s = min(Double(tw)/Double(im.width), Double(th)/Double(im.height))
    let w = Double(im.width)*s, h = Double(im.height)*s
    ctx.interpolationQuality = .high
    ctx.draw(im, in: CGRect(x: Double(x) + (Double(tw)-w)/2, y: Double(cellY), width: w, height: h))
  }
  let name = (p as NSString).lastPathComponent.components(separatedBy: ".")[0]
  let attr = NSAttributedString(string: name, attributes: [kCTFontAttributeName as NSAttributedString.Key: font, kCTForegroundColorAttributeName as NSAttributedString.Key: CGColor(red: 1, green: 1, blue: 1, alpha: 1)])
  ctx.saveGState(); ctx.clip(to: CGRect(x: x, y: cellY - cap, width: tw, height: cap))
  ctx.textPosition = CGPoint(x: Double(x)+1, y: Double(cellY - cap + 4)); CTLineDraw(CTLineCreateWithAttributedString(attr), ctx); ctx.restoreGState()
}
let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dst, ctx.makeImage()!, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
CGImageDestinationFinalize(dst)
