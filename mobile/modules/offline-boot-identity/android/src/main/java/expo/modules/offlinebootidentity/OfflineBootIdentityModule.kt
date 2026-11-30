package expo.modules.offlinebootidentity

import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class OfflineBootIdentityModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OfflineBootIdentity")

    Function("getBootInfo") {
      try {
        val context = appContext.reactContext
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N || context == null) {
          null
        } else {
          val bootCount = Settings.Global.getInt(context.contentResolver, "boot_count", -1)
          if (bootCount < 0) null else mapOf(
            "id" to "android:$bootCount",
            "elapsedMs" to SystemClock.elapsedRealtime().toDouble(),
          )
        }
      } catch (_: Exception) {
        null
      }
    }
  }
}
