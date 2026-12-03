import AVFoundation
import CoreImage
import Foundation
import UIKit

/// A video-only preview. All AVFoundation operations and the latest frame belong to this queue.
final class CameraPreview: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.versa.vvoice.camera")
    private let context = CIContext()
    private var session: AVCaptureSession?
    private var device: AVCaptureDevice?
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var rotationWatch: NSKeyValueObservation?
    private var frame: CVPixelBuffer?
    private var stopped = false

    func start(position: AVCaptureDevice.Position) async throws -> Bool {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Bool, Error>) in
            queue.async {
                do {
                    guard !self.stopped else { throw CancellationError() }
                    guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position) ?? (position == .back ? AVCaptureDevice.default(for: .video) : nil) else { throw CameraUnavailable() }
                    let input = try AVCaptureDeviceInput(device: device)
                    let session = AVCaptureSession(), output = AVCaptureVideoDataOutput()
                    session.automaticallyConfiguresApplicationAudioSession = false
                    session.sessionPreset = .vga640x480
                    guard session.canAddInput(input) else { throw CameraUnavailable() }
                    session.addInput(input)
                    guard session.canAddOutput(output) else { throw CameraUnavailable() }
                    session.addOutput(output)
                    output.alwaysDiscardsLateVideoFrames = true
                    output.setSampleBufferDelegate(self, queue: self.queue)
                    // Each lens is mounted its own way (the iPhone 17 front camera is a square sensor), so the angle that
                    // keeps the picture upright comes from the system, per device, and follows how the phone is held.
                    if let connection = output.connection(with: .video) {
                        let rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil)
                        let turn = { [weak connection] (angle: CGFloat) in
                            if let connection, connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
                        }
                        turn(rotation.videoRotationAngleForHorizonLevelCapture)
                        self.rotationWatch = rotation.observe(\.videoRotationAngleForHorizonLevelCapture, options: [.new]) { [weak self] coordinator, _ in
                            let angle = coordinator.videoRotationAngleForHorizonLevelCapture
                            self?.queue.async { if self?.stopped == false { turn(angle) } }
                        }
                        self.rotation = rotation
                    }
                    self.session = session; self.device = device
                    session.startRunning()
                    guard session.isRunning else { throw CameraUnavailable() }
                    let opposite: AVCaptureDevice.Position = device.position == .back ? .front : .back
                    continuation.resume(returning: AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: opposite) != nil)
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        if !stopped { frame = CMSampleBufferGetImageBuffer(sampleBuffer) }
    }

    func jpeg() async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard !self.stopped, self.session?.isRunning == true else { continuation.resume(throwing: CameraUnavailable()); return }
                guard let frame = self.frame else { continuation.resume(returning: nil); return }
                // The page re-encodes this frame once (640 px, liveFrameJpeg) before it is shared; only that encode
                // crosses the network. At 0.5 here a card held up to the lens was compressed twice and the model
                // misread it (12/02 22:47); 0.8 stays on the device, about 60-90 KB across the local bridge.
                let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
                let data = self.context.jpegRepresentation(of: CIImage(cvPixelBuffer: frame), colorSpace: CGColorSpaceCreateDeviceRGB(), options: [quality: 0.8])
                guard let data, data.count <= 1024 * 1024 else { continuation.resume(throwing: CameraUnavailable()); return }
                continuation.resume(returning: data)
            }
        }
    }

    /// The running session and its camera, for a live preview layer; nil before `start` returns or after `stop`.
    func previewSession() -> (AVCaptureSession, AVCaptureDevice)? {
        queue.sync { guard !stopped, let session, let device else { return nil }; return (session, device) }
    }

    func stop() {
        queue.async {
            self.stopped = true
            self.rotationWatch?.invalidate(); self.rotationWatch = nil; self.rotation = nil
            self.session?.stopRunning()
            self.session = nil; self.device = nil
            self.frame = nil
        }
    }
}
/// The camera's own live picture, laid over the page where the page shows its camera (`cameraLayout`).
/// It never takes touches: the page's buttons under it are cut out of it and stay usable.
@MainActor final class CameraLayerView: UIView {
    private let preview: AVCaptureVideoPreviewLayer
    private let rotation: AVCaptureDevice.RotationCoordinator
    private var rotationWatch: NSKeyValueObservation?
    init(session: AVCaptureSession, device: AVCaptureDevice) {
        preview = AVCaptureVideoPreviewLayer(session: session)
        rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: preview)
        super.init(frame: .zero)
        isUserInteractionEnabled = false; isHidden = true; clipsToBounds = true
        preview.videoGravity = .resizeAspectFill
        turn(rotation.videoRotationAngleForHorizonLevelPreview)
        rotationWatch = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.new]) { [weak self] coordinator, _ in
            let angle = coordinator.videoRotationAngleForHorizonLevelPreview
            Task { @MainActor in self?.turn(angle) }
        }
        layer.addSublayer(preview)
    }
    private func turn(_ angle: CGFloat) {
        if let connection = preview.connection, connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
    }
    @available(*, unavailable) required init?(coder: NSCoder) { nil }
    /// `frame` in the web view's coordinates (CSS pixels at zoom 1); `holes` are the page's controls, cut out.
    func apply(frame box: CGRect, radius: CGFloat, holes: [(CGRect, CGFloat)], visible: Bool) {
        CATransaction.begin(); CATransaction.setDisableActions(true)
        frame = box; layer.cornerRadius = radius; preview.frame = bounds
        if holes.isEmpty { layer.mask = nil } else {
            let path = UIBezierPath(rect: bounds)
            for (rect, r) in holes { path.append(UIBezierPath(roundedRect: rect.offsetBy(dx: -box.minX, dy: -box.minY), cornerRadius: r)) }
            let mask = CAShapeLayer(); mask.frame = bounds; mask.path = path.cgPath; mask.fillRule = .evenOdd
            layer.mask = mask
        }
        isHidden = !visible || box.width < 2 || box.height < 2
        CATransaction.commit()
    }
}

struct CameraUnavailable: LocalizedError {
    var errorDescription: String? { "摄像头不可用，请检查权限或选择相册图片。" }
}
