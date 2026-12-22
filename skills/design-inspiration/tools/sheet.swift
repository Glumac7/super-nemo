// usage: sheet <out.jpg> <cols> <thumb-w> <h/w ratio> <img...>
// Contact sheet via ImageIO/CoreGraphics (no browser). Images aspect-fit, bottom-aligned, captioned by file name. Reads AVIF/JPEG/PNG/WebP.
// Exit: 0 ok, 1 an image was unreadable (red UNREADABLE cell, path on stderr; the sheet is still written) or the output failed, 2 bad arguments.
import Foundation
import CoreGraphics
import ImageIO
import CoreText
import UniformTypeIdentifiers
func warn(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }
let a = CommandLine.arguments
guard a.count > 5, let cols = Int(a[2]), let tw = Int(a[3]), let ratio = Double(a[4]), cols > 0, tw > 0, Double(tw)*ratio >= 1 else {
  warn("usage: sheet <out.jpg> <cols> <thumb-w> <h/w ratio> <img...>  (positive numbers)"); exit(2)
}
let out = a[1], imgs = Array(a[5...]), cap = 16, gap = 6
// Checked as Double before any Int arithmetic can overflow. 65500 px is the JPEG side limit; 5e8 px is a 2 GB bitmap.
let wide = Double(cols)*(Double(tw)+Double(gap))+Double(gap)
let high = (Double(imgs.count)/Double(cols)).rounded(.up)*(Double(tw)*ratio+Double(cap+gap))+Double(gap)
guard wide <= 65500, high <= 65500, wide*high <= 5e8 else { warn("sheet too large: use fewer images, fewer columns or smaller thumbs"); exit(2) }
let th = Int(Double(tw)*ratio)
let rows = (imgs.count + cols - 1)/cols
let W = cols*(tw+gap)+gap, H = rows*(th+cap+gap)+gap
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
  warn("cannot allocate a \(W)x\(H) sheet"); exit(1)
}
ctx.setFillColor(CGColor(red: 0.2, green: 0.2, blue: 0.2, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
func line(_ s: String, _ size: Double) -> CTLine {
  CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: [
    kCTFontAttributeName as NSAttributedString.Key: CTFontCreateWithName("Helvetica" as CFString, size, nil),
    kCTForegroundColorAttributeName as NSAttributedString.Key: CGColor(red: 1, green: 1, blue: 1, alpha: 1)]))
}
// ImageIO reports no error for a truncated file (black, grey or empty thumbnail), so check for the end marker, or decode fully for other types.
func isComplete(_ src: CGImageSource, _ data: Data) -> Bool {
  switch CGImageSourceGetType(src) as String? {
  case UTType.png.identifier: return data.range(of: Data("IEND".utf8), options: .backwards) != nil
  case UTType.jpeg.identifier:  // the end must follow the last scan: an embedded thumbnail has its own end marker
    guard let end = data.range(of: Data([0xFF, 0xD9]), options: .backwards), let scan = data.range(of: Data([0xFF, 0xDA]), options: .backwards) else { return false }
    return end.lowerBound > scan.lowerBound
  default: return CGImageSourceCreateImageAtIndex(src, 0, nil)?.dataProvider?.data != nil
  }
}
var failed = false
for (i,p) in imgs.enumerated() {
  let c = i % cols, r = i / cols
  let x = gap + c*(tw+gap), yTop = gap + r*(th+cap+gap)
  let cellY = H - yTop - th  // CG origin bottom-left
  let cell = CGRect(x: x, y: cellY, width: tw, height: th)
  let opts = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: max(tw, th)*2, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary
  if let data = try? Data(contentsOf: URL(fileURLWithPath: p), options: .mappedIfSafe), let src = CGImageSourceCreateWithData(data as CFData, nil),
     isComplete(src, data), let im = CGImageSourceCreateThumbnailAtIndex(src, 0, opts) {
    ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1)); ctx.fill(cell)
    let s = min(Double(tw)/Double(im.width), Double(th)/Double(im.height))
    let w = Double(im.width)*s, h = Double(im.height)*s
    ctx.interpolationQuality = .high
    ctx.draw(im, in: CGRect(x: Double(x) + (Double(tw)-w)/2, y: Double(cellY), width: w, height: h))
  } else {
    warn("unreadable \(p)"); failed = true
    ctx.setFillColor(CGColor(red: 0.8, green: 0, blue: 0.1, alpha: 1)); ctx.fill(cell)
    ctx.textPosition = CGPoint(x: Double(x)+Double(tw)*0.1, y: Double(cellY)+Double(th)/2)
    ctx.saveGState(); ctx.clip(to: cell); CTLineDraw(line("UNREADABLE", Double(tw)/8), ctx); ctx.restoreGState()
  }
  let name = ((p as NSString).lastPathComponent as NSString).deletingPathExtension
  ctx.saveGState(); ctx.clip(to: CGRect(x: x, y: cellY - cap, width: tw, height: cap))
  ctx.textPosition = CGPoint(x: Double(x)+1, y: Double(cellY - cap + 4)); CTLineDraw(line(name, 11), ctx); ctx.restoreGState()
}
guard let im = ctx.makeImage(), let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { warn("cannot write \(out)"); exit(1) }
CGImageDestinationAddImage(dst, im, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
guard CGImageDestinationFinalize(dst) else { warn("cannot write \(out)"); exit(1) }
exit(failed ? 1 : 0)
