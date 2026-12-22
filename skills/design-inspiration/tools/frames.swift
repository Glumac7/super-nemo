// usage: frames <video> <out-prefix> <t1> [t2...]  -> <out-prefix>-<seconds, 3 decimals>s.jpg ; prints duration and each file
// t in seconds; negative = fraction of the length (-0.38); past the end = 0.1 s before the end.
// Exit: 0 all written, 1 unreadable video or a failed frame (reason on stderr), 2 bad arguments.
import Foundation; import AVFoundation; import ImageIO; import UniformTypeIdentifiers
func warn(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }
let a = CommandLine.arguments
let times = a.dropFirst(3).compactMap { Double($0) }.filter { $0.isFinite }
guard a.count > 3, times.count == a.count - 3 else { warn("usage: frames <video> <out-prefix> <t...>  (seconds, or negative for a fraction of the length)"); exit(2) }
let asset = AVURLAsset(url: URL(fileURLWithPath: a[1]))
let gen = AVAssetImageGenerator(asset: asset); gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero; gen.requestedTimeToleranceAfter = .zero
gen.maximumSize = CGSize(width: 1280, height: 1280)
let dur = CMTimeGetSeconds(asset.duration)
guard dur.isFinite, dur > 0 else { warn("cannot read video \(a[1])"); exit(1) }
print("duration", dur)
var failed = false
for ts in times {
  var t = ts < 0 ? dur * -ts : ts
  if t >= dur { t = max(0, dur - 0.1) }
  let out = "\(a[2])-\(String(format: "%.3f", t))s.jpg"
  do {
    let im = try gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 90_000), actualTime: nil)
    guard let d = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { throw CocoaError(.fileWriteUnknown) }
    CGImageDestinationAddImage(d, im, nil)
    guard CGImageDestinationFinalize(d) else { throw CocoaError(.fileWriteUnknown) }
    print(out)
  } catch { warn("fail \(out): \(error.localizedDescription)"); failed = true }
}
exit(failed ? 1 : 0)
