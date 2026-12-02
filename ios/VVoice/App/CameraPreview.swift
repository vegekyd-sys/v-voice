import AVFoundation
import CoreImage
import Foundation

/// A video-only preview. All AVFoundation operations and the latest frame belong to this queue.
final class CameraPreview: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.versa.vvoice.camera")
    private let context = CIContext()
    private var session: AVCaptureSession?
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
                    if let connection = output.connection(with: .video), connection.isVideoRotationAngleSupported(90) { connection.videoRotationAngle = 90 }
                    self.session = session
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
                let data = self.context.jpegRepresentation(of: CIImage(cvPixelBuffer: frame), colorSpace: CGColorSpaceCreateDeviceRGB(), options: [:])
                guard let data, data.count <= 1024 * 1024 else { continuation.resume(throwing: CameraUnavailable()); return }
                continuation.resume(returning: data)
            }
        }
    }

    func stop() {
        queue.async {
            self.stopped = true
            self.session?.stopRunning()
            self.session = nil
            self.frame = nil
        }
    }
}
struct CameraUnavailable: LocalizedError {
    var errorDescription: String? { "摄像头不可用，请检查权限或选择相册图片。" }
}
