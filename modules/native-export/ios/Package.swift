// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "NativeExportHelpers",
  platforms: [.macOS(.v12)],
  targets: [
    .target(name: "NativeExportHelpers", path: "Helpers"),
    .testTarget(name: "NativeExportHelpersTests", dependencies: ["NativeExportHelpers"], path: "Tests")
  ]
)
