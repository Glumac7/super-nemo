// usage: frames <video> <outprefix> <t1> [t2...]  (seconds) -> <outprefix>-<t>s.jpg ; prints duration
import Foundation; import AVFoundation; import ImageIO; import UniformTypeIdentifiers
let a = CommandLine.arguments
let asset = AVURLAsset(url: URL(fileURLWithPath: a[1]))
let gen = AVAssetImageGenerator(asset: asset); gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero; gen.requestedTimeToleranceAfter = .zero
gen.maximumSize = CGSize(width: 1280, height: 1280)
let dur = CMTimeGetSeconds(asset.duration); print("duration", dur)
for ts in a[3...] {
  var t = Double(ts)!; if t < 0 { t = dur * (-t) }   // negative = fraction of duration
  if t >= dur { t = max(0, dur - 0.1) }
  do {
    let im = try gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil)
    let out = "\(a[2])-\(String(format: "%.1f", t))s.jpg"
    let d = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(d, im, nil); CGImageDestinationFinalize(d); print(out)
  } catch { print("fail", t, error) }
}
