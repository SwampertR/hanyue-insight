"""Render the supported challenge alphabet as a grayscale PNG."""
import base64
import secrets
import struct
import zlib


# Each hexadecimal pair is one row of a five-pixel-wide glyph.
GLYPHS = {
    '2': '0e11010204081f', '3': '1e01010601111e', '4': '02060a121f0202',
    '5': '1f101e0101110e', '6': '0610101e11110e', '7': '1f010204080808',
    '8': '0e11110e11110e', '9': '0e11110f01020c',
    'A': '0e11111f111111', 'B': '1e11111e11111e', 'C': '0f10101010100f',
    'D': '1e11111111111e', 'E': '1f10101e10101f', 'F': '1f10101e101010',
    'G': '0f10101711110e', 'H': '1111111f111111', 'J': '0702020212120c',
    'K': '11121418141211', 'L': '1010101010101f', 'M': '111b1515111111',
    'N': '11191513111111', 'P': '1e11111e101010', 'Q': '0e11111115120d',
    'R': '1e11111e141211', 'S': '0f10100e01011e', 'T': '1f040404040404',
    'U': '1111111111110e', 'V': '11111111110a04', 'W': '11111115151b11',
    'X': '11110a040a1111', 'Y': '11110a04040404', 'Z': '1f01020408101f',
}
WIDTH, HEIGHT = 148, 48
INK_SCALE = 4


def png_chunk(kind, body):
    return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))


def render_challenge(code):
    rng = secrets.SystemRandom()
    pixels = [bytearray([244]) * WIDTH for _ in range(HEIGHT)]
    for _ in range(210):
        pixels[rng.randrange(HEIGHT)][rng.randrange(WIDTH)] = rng.randrange(155, 220)
    n = max(len(code), 1)
    step = 30 if n <= 4 else 26
    total_w = (n - 1) * step + 5 * INK_SCALE
    margin_x = max(12, (WIDTH - total_w) // 2)
    for index, char in enumerate(code):
        left = margin_x + step * index + rng.randint(-1, 1)
        top = rng.randint(8, 12)
        tilt = rng.choice((-1, 0, 1))
        ink = rng.randrange(23, 64)
        for row, bits in enumerate(bytes.fromhex(GLYPHS[char])):
            for column in range(5):
                if bits & (1 << (4 - column)):
                    x = left + column * INK_SCALE + tilt * (row - 3)
                    y = top + row * INK_SCALE
                    if 0 <= x and x + INK_SCALE <= WIDTH and 0 <= y and y + INK_SCALE <= HEIGHT:
                        for line in pixels[y:y + INK_SCALE]:
                            line[x:x + INK_SCALE] = bytes([ink]) * INK_SCALE
    for _ in range(3):
        start = rng.randrange(8, HEIGHT - 8)
        end = rng.randrange(8, HEIGHT - 8)
        for x in range(WIDTH):
            y = start + (end - start) * x // WIDTH
            pixels[y][x] = min(140, pixels[y][x])
    scanlines = b''.join(b'\0' + row for row in pixels)
    header = struct.pack('>IIBBBBB', WIDTH, HEIGHT, 8, 0, 0, 0, 0)
    png = (b'\x89PNG\r\n\x1a\n' + png_chunk(b'IHDR', header)
           + png_chunk(b'IDAT', zlib.compress(scanlines)) + png_chunk(b'IEND', b''))
    return 'data:image/png;base64,' + base64.b64encode(png).decode('ascii')
