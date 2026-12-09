import Capacitor
import CoreLocation
import CoreMotion
import Foundation

/// Raw sensors for City Stories' sensor fusion on iPhone.
///
/// - Location: Core Location at `kCLLocationAccuracyBestForNavigation`, activity type `.fitness`
///   (pedestrian), no distance filter, no automatic pausing. On iPhones with a dual-frequency
///   GNSS chip (L1 + L5, e.g. iPhone 14 Pro and newer Pro models) iOS uses L5 automatically;
///   apps cannot switch it on or off, and iOS does not report which satellites are used.
/// - Compass: `CLHeading.trueHeading` with its `headingAccuracy`.
/// - Gyro / acceleration: `CMDeviceMotion` at 50 Hz (bias-corrected by iOS), turned into
///   yaw rate around the vertical axis and vertical acceleration, sent in 100 ms batches.
@objc(FusedLocationPlugin)
public class FusedLocationPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "FusedLocationPlugin"
    public let jsName = "FusedLocation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    private let locationManager = CLLocationManager()
    private let motion = CMMotionManager()
    private let motionQueue = OperationQueue()
    private var batch: [[String: Any]] = []
    private let batchLock = NSLock()
    private var flushTimer: Timer?
    private var pendingStart: CAPPluginCall?

    private func now() -> Double { ProcessInfo.processInfo.systemUptime * 1000.0 }

    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.locationManager.delegate = self
            let status = self.locationManager.authorizationStatus
            if status == .notDetermined {
                self.pendingStart = call
                self.locationManager.requestWhenInUseAuthorization()
                return
            }
            self.begin(call, status: status)
        }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard let call = pendingStart, manager.authorizationStatus != .notDetermined else { return }
        pendingStart = nil
        begin(call, status: manager.authorizationStatus)
    }

    private func begin(_ call: CAPPluginCall, status: CLAuthorizationStatus) {
        guard status == .authorizedWhenInUse || status == .authorizedAlways else {
            call.reject("Location permission denied")
            return
        }
        let lm = locationManager
        lm.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        lm.activityType = .fitness
        lm.distanceFilter = kCLDistanceFilterNone
        lm.pausesLocationUpdatesAutomatically = false
        if let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String], modes.contains("location") {
            lm.allowsBackgroundLocationUpdates = true
            lm.showsBackgroundLocationIndicator = true
        }
        if lm.accuracyAuthorization == .reducedAccuracy {
            // User turned off "Precise Location": ask once for this walk.
            lm.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "WalkingTour")
        }
        lm.startUpdatingLocation()
        lm.headingFilter = 1
        lm.headingOrientation = .portrait
        if CLLocationManager.headingAvailable() { lm.startUpdatingHeading() }

        var gyro = false
        if motion.isDeviceMotionAvailable {
            gyro = true
            motion.deviceMotionUpdateInterval = 1.0 / 50.0
            motion.startDeviceMotionUpdates(using: .xArbitraryCorrectedZVertical, to: motionQueue) { [weak self] dm, _ in
                guard let self = self, let dm = dm else { return }
                let g = dm.gravity // points down, in g
                let w = dm.rotationRate // rad/s, device frame
                let a = dm.userAcceleration // g, device frame
                // up = -g; clockwise-from-above yaw rate = -(w · up) = w · g
                let yawRate = (w.x * g.x + w.y * g.y + w.z * g.z) * 180.0 / .pi
                let accV = -(a.x * g.x + a.y * g.y + a.z * g.z) * 9.80665
                self.batchLock.lock()
                self.batch.append(["t": dm.timestamp * 1000.0, "yawRate": yawRate, "accV": accV])
                self.batchLock.unlock()
            }
        }
        flushTimer?.invalidate()
        flushTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.flush() }

        call.resolve([
            "platform": "ios",
            "fusedProvider": "Core Location (best for navigation)",
            "gyroscope": gyro,
            "compass": CLLocationManager.headingAvailable(),
            "stepEvents": false,
            "clockNow": now(),
            "preciseLocation": lm.accuracyAuthorization == .fullAccuracy,
        ])
    }

    private func flush() {
        batchLock.lock()
        let samples = batch
        batch.removeAll(keepingCapacity: true)
        batchLock.unlock()
        if !samples.isEmpty { notifyListeners("motion", data: ["samples": samples, "clockNow": now()]) }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.locationManager.stopUpdatingLocation()
            self.locationManager.stopUpdatingHeading()
            self.motion.stopDeviceMotionUpdates()
            self.flushTimer?.invalidate()
            self.flushTimer = nil
            call.resolve()
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        for loc in locations where loc.horizontalAccuracy >= 0 {
            var data: [String: Any] = [
                "lat": loc.coordinate.latitude,
                "lng": loc.coordinate.longitude,
                "accuracy": loc.horizontalAccuracy,
                "t": now() - Date().timeIntervalSince(loc.timestamp) * 1000.0,
                "clockNow": now(),
                "source": "ios-corelocation",
            ]
            if loc.speed >= 0 { data["speed"] = loc.speed }
            if loc.speedAccuracy >= 0 { data["speedAccuracy"] = loc.speedAccuracy }
            if loc.course >= 0 { data["course"] = loc.course }
            if loc.courseAccuracy >= 0 { data["courseAccuracy"] = loc.courseAccuracy }
            notifyListeners("fix", data: data)
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        guard newHeading.headingAccuracy >= 0 else { return }
        let h = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading
        notifyListeners("heading", data: ["heading": h, "accuracy": newHeading.headingAccuracy, "t": now(), "clockNow": now()])
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        notifyListeners("error", data: ["message": error.localizedDescription])
    }
}
