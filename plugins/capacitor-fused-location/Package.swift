// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CapacitorFusedLocation",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "CapacitorFusedLocation", targets: ["FusedLocationPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor.git", from: "9.0.0")
    ],
    targets: [
        .target(
            name: "FusedLocationPlugin",
            dependencies: [.product(name: "Capacitor", package: "capacitor")],
            path: "ios/Sources/FusedLocationPlugin")
    ]
)
