#if DEBUG
  import QuartzCore
  import UIKit

  /// Frames that came late, for measuring. `-frameLog <name>`: Library/Caches/<name>.frames gets "<ms since start> <gap ms>
  /// <main thread's CPU ms in it>" for every gap over 1.5 frames and "<ms> frames <n>" each second.
  @MainActor
  final class FrameLog: NSObject {
    private static var shared: FrameLog?
    private let file: FileHandle
    private let origin = CACurrentMediaTime()
    private var last = 0.0, cpu: UInt64 = 0, frames = 0, second = 0.0

    static func start() {
      guard shared == nil, let name = UserDefaults.standard.string(forKey: "frameLog") else { return }
      let url = URL.cachesDirectory.appending(path: "\(name).frames")
      FileManager.default.createFile(atPath: url.path(), contents: nil)
      guard let file = try? FileHandle(forWritingTo: url) else { return }
      shared = FrameLog(file)
      for (name, word) in [(UIResponder.keyboardWillShowNotification, "keyboard begins"), (UIResponder.keyboardDidShowNotification, "keyboard is up")] {
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in MainActor.assumeIsolated { note(word) } }
      }
    }

    static func note(_ text: String) {
      guard let shared else { return }
      shared.file.write(Data("\(Int((CACurrentMediaTime() - shared.origin) * 1000)) note \(text)\n".utf8))
    }

    private init(_ file: FileHandle) {
      self.file = file
      super.init()
      let link = CADisplayLink(target: self, selector: #selector(tick))
      link.add(to: .main, forMode: .common)
    }

    /// As the system counts it against the app.
    private static var megabytes: Int {
      var info = task_vm_info_data_t()
      var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
      let ok = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) } }
      return ok == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : 0
    }

    @objc private func tick(_ link: CADisplayLink) {
      let used = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
      let ms = Int((link.timestamp - origin) * 1000)
      if last > 0 {
        let gap = link.timestamp - last
        frames += 1
        if gap > link.duration * 1.5 { file.write(Data("\(ms) \(Int(gap * 1000)) \((used - cpu) / 1_000_000)\n".utf8)) }
        if link.timestamp - second >= 1 { file.write(Data("\(ms) frames \(frames)\n\(ms) note memory \(Self.megabytes)\n".utf8)); frames = 0; second = link.timestamp }
      }
      last = link.timestamp
      cpu = used
    }
  }
#endif
