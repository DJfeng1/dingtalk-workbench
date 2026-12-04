"""生成工作台桌面图标 (ICO)"""
from PIL import Image, ImageDraw
import os

SIZE = 256
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets")
os.makedirs(OUT_DIR, exist_ok=True)


def rounded_rect(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def make_icon():
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 渐变背景（用多条线模拟）
    top = (22, 119, 255)
    bottom = (9, 88, 217)
    for y in range(SIZE):
        t = y / (SIZE - 1)
        r = int(top[0] + (bottom[0] - top[0]) * t)
        g = int(top[1] + (bottom[1] - top[1]) * t)
        b = int(top[2] + (bottom[2] - top[2]) * t)
        d.line([(0, y), (SIZE, y)], fill=(r, g, b, 255))

    # 圆角遮罩
    mask = Image.new("L", (SIZE, SIZE), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=56, fill=255)
    img.putalpha(mask)

    # 白色对话气泡
    d = ImageDraw.Draw(img)
    bubble = [48, 62, 208, 168]
    rounded_rect(d, bubble, 30, (255, 255, 255, 240))

    # 气泡尾巴
    d.polygon([(86, 160), (86, 202), (128, 166)], fill=(255, 255, 255, 240))

    # 气泡里三个点
    for i, cx in enumerate([92, 128, 164]):
        d.ellipse([cx - 11, 105, cx + 11, 127], fill=(22, 119, 255, 255))

    # 右上角闪电/星标（代表 AI）
    star = [(196, 40), (203, 62), (226, 62), (208, 76), (214, 98),
            (196, 84), (178, 98), (184, 76), (166, 62), (189, 62)]
    d.polygon(star, fill=(255, 214, 102, 255))

    return img


def main():
    img = make_icon()
    ico_path = os.path.join(OUT_DIR, "icon.ico")
    img.save(ico_path, format="ICO",
             sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    png_path = os.path.join(OUT_DIR, "icon.png")
    img.save(png_path, format="PNG")

    print("OK", ico_path, os.path.getsize(ico_path), "bytes")
    print("OK", png_path, os.path.getsize(png_path), "bytes")


if __name__ == "__main__":
    main()
