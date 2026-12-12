"""
gen_icon_v2.py — 从用户提供的图生成 App 图标
源图 800x800，角色在**上半部**，下半部是书和文字。
策略：
  A 版：头部特写（脸 + 星饰），小尺寸下辨识度最高
  B 版：完整小人（去文字），保留全身但缩小
生成标准 mipmap + 自适应图标前景 + 网页 icon
"""
from PIL import Image, ImageDraw, ImageFilter
import os
import sys

# 源图 / 输出目录可用命令行覆盖：
#   python tools/gen_icon_v2.py 源图.png [res 目录] [网页 img 目录]
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(REPO, "tools", "user_icon_src.png")
RES = sys.argv[2] if len(sys.argv) > 2 else os.path.join(REPO, "android", "app", "src", "main", "res")
WEB = sys.argv[3] if len(sys.argv) > 3 else os.path.join(REPO, "app", "img")

if not os.path.exists(SRC):
    raise SystemExit("找不到源图：%s（用 python tools/gen_icon_v2.py 源图.png 指定）" % SRC)

SIZES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}

def rounded(img, radius_ratio=0.22):
    """给图片加圆角遮罩，返回 RGBA"""
    w, h = img.size
    mask = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(mask)
    r = int(min(w, h) * radius_ratio)
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=r, fill=255)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out

def circular(img):
    w, h = img.size
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, w - 1, h - 1], fill=255)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out

def strip_white_edge(img, tol=238):
    """
    源图是带白边的贴纸风。
    把贴近纯白的像素变透明，让图标在浅色底上不露白圈。
    从四边向内泛洪，只清理与外部连通的白色，角色内部的白色（眼白、书页）保留。
    """
    from collections import deque
    im = img.convert("RGBA")
    w, h = im.size
    px = im.load()
    seen = [[False] * w for _ in range(h)]
    q = deque()

    def whiteish(x, y):
        r, g, b, a = px[x, y]
        return a > 0 and r >= tol and g >= tol and b >= tol

    for x in range(w):
        for y in (0, h - 1):
            if whiteish(x, y) and not seen[y][x]:
                seen[y][x] = True
                q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            if whiteish(x, y) and not seen[y][x]:
                seen[y][x] = True
                q.append((x, y))

    while q:
        x, y = q.popleft()
        r, g, b, a = px[x, y]
        px[x, y] = (r, g, b, 0)
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < w and 0 <= ny < h and not seen[ny][nx] and whiteish(nx, ny):
                seen[ny][nx] = True
                q.append((nx, ny))

    return im


def crop_head(src):
    """
    头部特写：只要脸和星饰，把书和文字全部裁掉。
    源图 800x800：
      - 左右耳尖约在 x=90 .. 720
      - 眼睛在 y≈380..470
      - 星饰在 (560, 250)
      - 书的上沿从 y≈480 开始
    取以眼睛为中心、边长 430 的方框，正好把耳朵、星饰、眼睛装下，
    下沿落在书本上方，不把文字带进来。
    """
    cx, cy = 400, 330
    half = 195           # 390x390 取景，下沿完全避开书本
    box = (cx - half, cy - half, cx + half, cy + half)
    box = (
        max(0, box[0]), max(0, box[1]),
        min(src.width, box[2]), min(src.height, box[3]),
    )
    return src.crop(box)

def main():
    src = Image.open(SRC).convert("RGB")
    print("源图:", src.size)

    # ---- A 版：头部特写 + 去白边 ----
    head_rgb = crop_head(src)
    head = strip_white_edge(head_rgb)   # RGBA，白边透明
    head_rgb.save(os.path.join(WEB, "..", "..", "build", "icon_variant_A_head.png"))

    for folder, size in SIZES.items():
        out_dir = os.path.join(RES, folder)
        os.makedirs(out_dir, exist_ok=True)

        # 普通图标：白底 + 圆角（看起来像贴纸贴在浅色卡片上）
        flat = Image.new("RGBA", head.size, (237, 235, 255, 255))
        flat = Image.alpha_composite(flat, head)
        flat = flat.convert("RGB").resize((size, size), Image.LANCZOS)
        rounded(flat).save(os.path.join(out_dir, "ic_launcher.png"))

        # 圆形图标
        circular(flat.resize((size, size), Image.LANCZOS)).save(
            os.path.join(out_dir, "ic_launcher_round.png"))

    # ---- 自适应图标前景：保持透明，只放角色 ----
    fg_size = 432
    canvas = Image.new("RGBA", (fg_size, fg_size), (0, 0, 0, 0))
    inner_size = int(fg_size * 0.72)
    inner = head.resize((inner_size, inner_size), Image.LANCZOS)
    off = (fg_size - inner_size) // 2
    canvas.paste(inner, (off, off), inner)
    canvas.save(os.path.join(RES, "drawable", "ic_launcher_foreground.png"))

    # ---- 网页图标 ----
    os.makedirs(WEB, exist_ok=True)
    web = Image.new("RGBA", (512, 512), (237, 235, 255, 255))
    web = Image.alpha_composite(web, head.resize((512, 512), Image.LANCZOS))
    web.convert("RGB").save(os.path.join(WEB, "icon.png"))

    print("生成完成")
    for folder, size in SIZES.items():
        p = os.path.join(RES, folder, "ic_launcher.png")
        print(f"  {folder:<16} {size:>4}px  {os.path.getsize(p)} bytes")

if __name__ == "__main__":
    main()
