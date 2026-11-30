import Darwin
import ExpoModulesCore

public class OfflineBootIdentityModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OfflineBootIdentity")

    Function("getBootInfo") { () -> [String: Any]? in
      var bootTime = timeval()
      var size = MemoryLayout<timeval>.size
      guard sysctlbyname("kern.boottime", &bootTime, &size, nil, 0) == 0 else {
        return nil
      }

      var timebase = mach_timebase_info_data_t()
      guard mach_timebase_info(&timebase) == KERN_SUCCESS else {
        return nil
      }

      let elapsedMs = Double(mach_continuous_time())
        * Double(timebase.numer)
        / Double(timebase.denom)
        / 1_000_000

      return [
        "id": "ios:\(bootTime.tv_sec):\(bootTime.tv_usec)",
        "elapsedMs": floor(elapsedMs),
      ]
    }
  }
}
