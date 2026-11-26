// swift-tools-version:5.9
import PackageDescription

// Builds with Swift Package Manager only (no Xcode project needed):
//   swift build -c release
let package = Package(
    name: "audio-helper",
    // Core Audio process taps (CATapDescription / AudioHardwareCreateProcessTap) need 14.2;
    // the design targets 14.4+.
    platforms: [.macOS("14.4")],
    targets: [
        .executableTarget(
            name: "audio-helper",
            path: "Sources/audio-helper",
            exclude: ["Info.plist"],
            linkerSettings: [
                // Embed an Info.plist in the Mach-O so the binary carries its own usage
                // descriptions and bundle identifier when it is its own "responsible process"
                // for TCC. When launched from a terminal or from the Electron app, the parent
                // app's Info.plist is what macOS shows in the prompt.
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/audio-helper/Info.plist",
                ])
            ]
        )
    ]
)
