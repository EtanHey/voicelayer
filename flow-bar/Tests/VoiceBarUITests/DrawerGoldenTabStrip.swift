import AppKit
import XCTest

/// A view-cache render omits AppKit's selected segment on macOS 27. Take just the tab strip
/// from the WindowServer so the drawer body keeps the existing fixed-scale renderer.
@MainActor
enum DrawerGoldenTabStrip {
    static func render(_ host: NSView, captureFrom window: NSWindow?) throws -> NSBitmapImageRep {
        // Capture the native selection before the view is drawn into the bitmap cache.
        let composited = try window.map(captureWindow)
        let bitmap = try EtanQA0510Tests.fixedScaleBitmap(host)
        guard let composited else { return bitmap }

        let width = bitmap.pixelsWide
        let height = bitmap.pixelsHigh
        let bandHeight = 96 // The top 48 pt at 2x, ending above the drawer body.
        let band = CGRect(x: 0, y: 0, width: width, height: bandHeight)
        let matchingSize = composited.width == width && composited.height == height
        let strip = try XCTUnwrap(matchingSize ? composited.cropping(to: band) : nil,
                                  "The drawer compositor must produce a 2x tab strip")
        let cached = try XCTUnwrap(bitmap.cgImage)
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: cached.colorSpace ?? CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        context.setBlendMode(.copy)
        context.draw(cached, in: CGRect(x: 0, y: 0, width: width, height: height))
        context.draw(strip, in: CGRect(x: 0, y: height - bandHeight, width: width, height: bandHeight))
        let result = NSBitmapImageRep(cgImage: try XCTUnwrap(context.makeImage()))
        result.size = bitmap.size
        return result
    }

    private static func captureWindow(_ window: NSWindow) throws -> CGImage {
        typealias Capture = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        let lookup = try XCTUnwrap(UnsafeMutableRawPointer(bitPattern: -2))
        let symbol = try XCTUnwrap(dlsym(lookup, "CGWindowListCreateImage"))
        let capture = unsafeBitCast(symbol, to: Capture.self)
        let options = CGWindowImageOption.boundsIgnoreFraming.union(.bestResolution)
        return try XCTUnwrap(capture(.null, CGWindowListOption.optionIncludingWindow.rawValue,
                                     UInt32(window.windowNumber), options.rawValue)?.takeRetainedValue())
    }
}
