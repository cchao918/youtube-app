#!/usr/bin/env python3
# 生成 YouTube 风格圆角图标（Deepin 原生风格）
from PIL import Image, ImageDraw

def make_icon(size):
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # 圆角矩形（红色背景，接近 YouTube 红 #FF0000）
    radius = size * 0.22
    d.rounded_rectangle(
        [0, 0, size - 1, size - 1],
        radius=radius,
        fill=(255, 0, 0, 255)
    )
    # 白色播放三角（居中略偏右，符合视觉重心）
    cx = size * 0.5
    cy = size * 0.5
    w = size * 0.34
    h = size * 0.40
    # 三角形三个点：左顶点偏右一点
    x0 = cx - w * 0.35
    y0 = cy - h / 2
    x1 = cx + w * 0.5
    y1 = cy
    x2 = cx - w * 0.35
    y2 = cy + h / 2
    d.polygon([(x0, y0), (x1, y1), (x2, y2)], fill=(255, 255, 255, 255))
    return img

sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
for s in sizes:
    make_icon(s).save(f'icons/{s}x{s}.png')

# 主图标 icon.png（512 足够，electron-builder 会用多尺寸目录）
make_icon(512).save('icons/icon.png')
print('图标已生成:', sizes)
