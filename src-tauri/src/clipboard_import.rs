use screen_watch_core::detect::RgbFrame;
use std::{io::Cursor, path::PathBuf};

#[derive(Debug, Default)]
pub struct ClipboardTemplateImages {
    pub paths: Vec<PathBuf>,
    pub frames: Vec<RgbFrame>,
}

#[derive(Debug, thiserror::Error)]
pub enum ClipboardImportError {
    #[error("剪贴板里没有图片；用截图工具复制后再按 Ctrl+V。")]
    NoImages,
    #[error("{0}")]
    Platform(String),
    #[error("cannot decode clipboard image: {0}")]
    Decode(String),
}

pub fn read_clipboard_template_images() -> Result<ClipboardTemplateImages, ClipboardImportError> {
    read_clipboard_template_images_platform()
}

#[cfg(windows)]
fn read_clipboard_template_images_platform() -> Result<ClipboardTemplateImages, ClipboardImportError>
{
    use windows::Win32::{
        System::{
            DataExchange::GetClipboardData,
            Ole::{CF_DIB, CF_DIBV5, CF_HDROP},
        },
        UI::Shell::HDROP,
    };

    open_clipboard_with_retry()?;
    let _guard = ClipboardGuard;

    let mut out = ClipboardTemplateImages::default();
    if clipboard_format_available(u32::from(CF_HDROP.0)) {
        let handle = unsafe { GetClipboardData(u32::from(CF_HDROP.0)) }.map_err(|err| {
            ClipboardImportError::Platform(format!("cannot read clipboard file list: {err}"))
        })?;
        out.paths = clipboard_file_paths(HDROP(handle.0))
            .into_iter()
            .filter(|path| is_supported_image_path(path))
            .collect();
    }

    if clipboard_format_available(u32::from(CF_DIBV5.0)) {
        if let Some(frame) = clipboard_dib_frame(u32::from(CF_DIBV5.0))? {
            out.frames.push(frame);
        }
    } else if clipboard_format_available(u32::from(CF_DIB.0)) {
        if let Some(frame) = clipboard_dib_frame(u32::from(CF_DIB.0))? {
            out.frames.push(frame);
        }
    }

    if out.paths.is_empty() && out.frames.is_empty() {
        return Err(ClipboardImportError::NoImages);
    }
    Ok(out)
}

#[cfg(windows)]
struct ClipboardGuard;

#[cfg(windows)]
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::System::DataExchange::CloseClipboard();
        }
    }
}

#[cfg(windows)]
fn open_clipboard_with_retry() -> Result<(), ClipboardImportError> {
    use std::{thread, time::Duration};
    use windows::Win32::System::DataExchange::OpenClipboard;

    const ATTEMPTS: usize = 12;
    const RETRY_DELAY: Duration = Duration::from_millis(25);

    let mut last_error = None;
    for attempt in 0..ATTEMPTS {
        match unsafe { OpenClipboard(None) } {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_error = Some(err);
                if attempt + 1 < ATTEMPTS {
                    thread::sleep(RETRY_DELAY);
                }
            }
        }
    }

    Err(ClipboardImportError::Platform(format!(
        "cannot open clipboard: {}",
        last_error
            .map(|err| err.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    )))
}

#[cfg(windows)]
fn clipboard_format_available(format: u32) -> bool {
    unsafe { windows::Win32::System::DataExchange::IsClipboardFormatAvailable(format).is_ok() }
}

#[cfg(windows)]
fn clipboard_file_paths(hdrop: windows::Win32::UI::Shell::HDROP) -> Vec<PathBuf> {
    use windows::Win32::UI::Shell::DragQueryFileW;

    let count = unsafe { DragQueryFileW(hdrop, u32::MAX, None) };
    let mut paths = Vec::new();
    for index in 0..count {
        let len = unsafe { DragQueryFileW(hdrop, index, None) };
        if len == 0 {
            continue;
        }
        let mut buffer = vec![0u16; len as usize + 1];
        let written = unsafe { DragQueryFileW(hdrop, index, Some(&mut buffer)) };
        if written == 0 {
            continue;
        }
        paths.push(PathBuf::from(String::from_utf16_lossy(
            &buffer[..written as usize],
        )));
    }
    paths
}

#[cfg(windows)]
fn clipboard_dib_frame(format: u32) -> Result<Option<RgbFrame>, ClipboardImportError> {
    use std::slice;
    use windows::Win32::{
        Foundation::HGLOBAL,
        System::{
            DataExchange::GetClipboardData,
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
    };

    let handle = unsafe { GetClipboardData(format) }.map_err(|err| {
        ClipboardImportError::Platform(format!("cannot read clipboard image: {err}"))
    })?;
    let hglobal = HGLOBAL(handle.0);
    let size = unsafe { GlobalSize(hglobal) };
    if size == 0 {
        return Err(ClipboardImportError::Platform(
            "clipboard image data is empty".to_string(),
        ));
    }
    let ptr = unsafe { GlobalLock(hglobal) };
    if ptr.is_null() {
        return Err(ClipboardImportError::Platform(
            "cannot lock clipboard image data".to_string(),
        ));
    }
    let bytes = unsafe { slice::from_raw_parts(ptr.cast::<u8>(), size) }.to_vec();
    unsafe {
        let _ = GlobalUnlock(hglobal);
    }
    dib_to_rgb_frame(&bytes).map(Some)
}

#[cfg(not(windows))]
fn read_clipboard_template_images_platform() -> Result<ClipboardTemplateImages, ClipboardImportError>
{
    Err(ClipboardImportError::Platform(
        "clipboard image import is only implemented on Windows".to_string(),
    ))
}

fn is_supported_image_path(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|item| item.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "bmp" | "webp"
            )
        })
        .unwrap_or(false)
}

pub(crate) fn dib_to_rgb_frame(dib: &[u8]) -> Result<RgbFrame, ClipboardImportError> {
    let offset = dib_pixel_offset(dib)?;
    let file_size = dib
        .len()
        .checked_add(14)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| ClipboardImportError::Decode("DIB is too large".into()))?;
    // image 0.25.10's headerless V4/V5 BI_BITFIELDS path skips another 12 bytes
    // after the embedded masks. A BMP header makes the actual pixel start explicit.
    let mut bmp = Vec::with_capacity(file_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&((offset + 14) as u32).to_le_bytes());
    bmp.extend_from_slice(dib);
    let decoder = image::codecs::bmp::BmpDecoder::new(Cursor::new(bmp))
        .map_err(|err| ClipboardImportError::Decode(err.to_string()))?;
    let image = image::DynamicImage::from_decoder(decoder)
        .map_err(|err| ClipboardImportError::Decode(err.to_string()))?
        .to_rgb8();
    RgbFrame::new(image.width(), image.height(), image.into_raw())
        .map_err(ClipboardImportError::Decode)
}

fn dib_pixel_offset(dib: &[u8]) -> Result<usize, ClipboardImportError> {
    let invalid = || ClipboardImportError::Decode("invalid or truncated DIB header/palette".into());
    let header = dib.get(..4).ok_or_else(invalid)?;
    let header = u32::from_le_bytes(header.try_into().unwrap()) as usize;
    if !matches!(header, 12 | 40 | 52 | 56 | 108 | 124) || dib.len() < header {
        return Err(invalid());
    }
    let (bits_at, palette_entry) = if header == 12 { (10, 3) } else { (14, 4) };
    let bits = u16::from_le_bytes(dib[bits_at..bits_at + 2].try_into().unwrap());
    let u32_at = |pos| u32::from_le_bytes(dib[pos..pos + 4].try_into().unwrap());
    let colors = if header == 12 { 0 } else { u32_at(32) as usize };
    let colors = if colors == 0 && bits <= 8 {
        1usize << bits
    } else {
        colors
    };
    // BITMAPINFOHEADER stores masks after the header; V2/V3/V4/V5 embed them.
    let masks = if header == 40 && u32_at(16) == 3 {
        12
    } else {
        0
    };
    let offset = colors
        .checked_mul(palette_entry)
        .and_then(|n| n.checked_add(header + masks))
        .ok_or_else(invalid)?;
    if offset >= dib.len() {
        return Err(invalid());
    }
    Ok(offset)
}

#[cfg(test)]
mod tests {
    use super::{dib_to_rgb_frame, is_supported_image_path};
    use std::path::Path;

    #[test]
    fn dib_v4_v5_preserve_pixels_without_horizontal_wrap() {
        // Unique odd-width pixels expose both a three-pixel shift and row wrap.
        let rgba = image::RgbaImage::from_fn(19, 21, |x, y| {
            image::Rgba([(x * 11) as u8, (y * 9) as u8, ((x + y) * 5) as u8, 255])
        });
        let expected = image::DynamicImage::ImageRgba8(rgba.clone())
            .to_rgb8()
            .into_raw();
        let mut encoded = std::io::Cursor::new(Vec::new());
        rgba.write_to(&mut encoded, image::ImageFormat::Bmp)
            .unwrap();
        let v4 = encoded.into_inner()[14..].to_vec();
        let mut v5 = v4.clone();
        v5.splice(108..108, [0; 16]);
        v5[..4].copy_from_slice(&124u32.to_le_bytes());
        for dib in [v4, v5] {
            // Clipboard allocations can include padding after the pixel array.
            let mut padded = dib.clone();
            padded.extend_from_slice(&[0; 12]);
            for data in [padded, dib] {
                let frame = dib_to_rgb_frame(&data).unwrap();
                assert_eq!((frame.width, frame.height), (19, 21));
                assert_eq!(frame.pixels, expected);
            }
        }
    }

    #[test]
    fn dib_rejects_truncated_header_palette_and_pixels() {
        for bytes in [vec![], vec![0; 3], 124u32.to_le_bytes().to_vec()] {
            assert!(dib_to_rgb_frame(&bytes).is_err());
        }
        let mut dib = vec![0; 40];
        dib[..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&1i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&24u16.to_le_bytes());
        assert!(dib_to_rgb_frame(&dib).is_err());
        dib.extend_from_slice(&[0; 4]);
        dib[32..36].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(dib_to_rgb_frame(&dib).is_err());
    }

    #[test]
    fn dib_keeps_info_external_masks_and_core_palette_offsets() {
        let mut info = vec![0; 40];
        info[..4].copy_from_slice(&40u32.to_le_bytes());
        info[4..8].copy_from_slice(&1i32.to_le_bytes());
        info[8..12].copy_from_slice(&(-1i32).to_le_bytes());
        info[12..14].copy_from_slice(&1u16.to_le_bytes());
        info[14..16].copy_from_slice(&32u16.to_le_bytes());
        info[16..20].copy_from_slice(&3u32.to_le_bytes());
        for mask in [0x00ff0000u32, 0x0000ff00, 0x000000ff] {
            info.extend_from_slice(&mask.to_le_bytes());
        }
        info.extend_from_slice(&[30, 20, 10, 255]);
        assert_eq!(dib_to_rgb_frame(&info).unwrap().pixels, [10, 20, 30]);

        let mut core = vec![0; 12];
        core[..4].copy_from_slice(&12u32.to_le_bytes());
        core[4..6].copy_from_slice(&1u16.to_le_bytes());
        core[6..8].copy_from_slice(&1u16.to_le_bytes());
        core[8..10].copy_from_slice(&1u16.to_le_bytes());
        core[10..12].copy_from_slice(&1u16.to_le_bytes());
        core.extend_from_slice(&[30, 20, 10, 60, 50, 40]);
        core.extend_from_slice(&[0x80, 0, 0, 0]);
        assert_eq!(dib_to_rgb_frame(&core).unwrap().pixels, [40, 50, 60]);
    }

    #[test]
    fn supported_image_path_matches_python_clipboard_extensions() {
        for path in ["one.png", "two.JPG", "three.jpeg", "four.bmp", "five.webp"] {
            assert!(is_supported_image_path(Path::new(path)), "{path}");
        }
        assert!(!is_supported_image_path(Path::new("notes.txt")));
        assert!(!is_supported_image_path(Path::new("no-extension")));
    }

    #[test]
    fn dib_to_rgb_frame_decodes_bottom_up_24bpp_rows() {
        let mut dib = Vec::new();
        dib.extend_from_slice(&40u32.to_le_bytes());
        dib.extend_from_slice(&2i32.to_le_bytes());
        dib.extend_from_slice(&2i32.to_le_bytes());
        dib.extend_from_slice(&1u16.to_le_bytes());
        dib.extend_from_slice(&24u16.to_le_bytes());
        dib.extend_from_slice(&0u32.to_le_bytes());
        dib.extend_from_slice(&16u32.to_le_bytes());
        dib.extend_from_slice(&0i32.to_le_bytes());
        dib.extend_from_slice(&0i32.to_le_bytes());
        dib.extend_from_slice(&0u32.to_le_bytes());
        dib.extend_from_slice(&0u32.to_le_bytes());
        dib.extend_from_slice(&[30, 20, 10, 60, 50, 40, 0, 0]);
        dib.extend_from_slice(&[90, 80, 70, 120, 110, 100, 0, 0]);

        let frame = dib_to_rgb_frame(&dib).unwrap();

        assert_eq!(frame.width, 2);
        assert_eq!(frame.height, 2);
        assert_eq!(
            frame.pixels,
            vec![
                70, 80, 90, 100, 110, 120, //
                10, 20, 30, 40, 50, 60,
            ]
        );
    }
}
