from PIL import Image
import os

img_path = r'C:\Users\whp\.paopao\projects\D_-githubProjects-paopaobot2\session_cdaf8942deb14d8c\attachments\files\asset_d4affbbb0c2148f1-image.png'

print('=== 图片文件分析 ===')
print(f'文件路径: {img_path}')
print(f'文件存在: {os.path.exists(img_path)}')
print(f'文件大小: {os.path.getsize(img_path)} bytes')

try:
    with Image.open(img_path) as img:
        print(f'格式: {img.format}')
        print(f'模式: {img.mode}')
        print(f'尺寸: {img.size}')
        print(f'宽度: {img.width}')
        print(f'高度: {img.height}')
        
        # 检查是否有异常
        print(f'\n=== 详细信息 ===')
        print(f'Info: {img.info}')
        
        # 尝试加载像素数据
        try:
            img.load()
            print('像素数据加载成功')
        except Exception as e:
            print(f'像素数据加载失败: {e}')
            
except Exception as e:
    print(f'打开图片失败: {e}')
    import traceback
    traceback.print_exc()
