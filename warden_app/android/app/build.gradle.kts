plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

import java.util.Properties

val keystoreProperties = Properties()
// Signing secrets live outside the repo; never place key.properties or the jks here.
val keystorePropertiesFile = System.getenv("WARDEN_ANDROID_KEY_PROPERTIES")?.let { File(it) }
    ?: File(System.getProperty("user.home"), ".config/warden/secrets/android/key.properties")
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(keystorePropertiesFile.inputStream())
}

android {
    namespace = "com.warden.app"
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "com.warden.app"
        // The embedded Tailscale AAR (gomobile) requires API 26.
        minSdk = maxOf(flutter.minSdkVersion, 26)
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        create("release") {
            if (keystorePropertiesFile.exists()) {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    // In-process Tailscale (tsnet) built with gomobile from
    // ../warden-android/tsnetproxy/proxy.go. Runs a userspace WireGuard node
    // inside the app, so no separate Tailscale app is required.
    implementation(files("libs/tailscale.aar"))

    // camera_android_camerax references CallbackToFutureAdapter from here; the
    // release build fails to compile the camera-plugin jar without it.
    implementation("androidx.concurrent:concurrent-futures:1.2.0")

    // Required by flutter_local_notifications for scheduled notifications.
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")
}
