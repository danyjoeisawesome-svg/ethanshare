package app.ethanshare.mobile

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

  /** The main component registered from JavaScript (index.js). */
  override fun getMainComponentName(): String = "EthanShare"

  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Opened from another app's Share menu: queue the files (sent once paired).
    if (savedInstanceState == null) Core.share(Core.urisFrom(intent))
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    Core.share(Core.urisFrom(intent))
  }
}
