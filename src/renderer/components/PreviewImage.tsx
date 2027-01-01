import { useRef, useState } from 'react';
import { App, Button, Modal } from 'antd';
import { CopyOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons';

export function PreviewImage({ src, alt, size }: { src: string; alt: string; size?: number }) {
  const image = useRef<HTMLImageElement>(null);
  const { message } = App.useApp();
  const [zoom, setZoom] = useState(0);
  const [roomForCopy, setRoomForCopy] = useState(false);
  const [failed, setFailed] = useState('');
  const copy = async () => {
    const img = image.current;
    if (!img || !img.naturalWidth) return void message.warning('图片尚未加载完成');
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error();
      context.drawImage(img, 0, 0);
      const png = new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(blob => blob ? resolve(blob) : reject(), 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      message.success('已复制图片');
    } catch {
      message.error('无法复制图片，请检查原图或系统剪贴板');
    }
  };
  if (!src || failed === src) return <span className="image-error">图片不可用 · {alt}</span>;
  return <span className="preview-image" style={{ maxWidth: size || '100%' }}>
    <button type="button" className="preview-thumb" title="预览图片" aria-label={'预览图片 ' + alt}
      onClick={() => setZoom(1)}>
      <img loading="lazy" decoding="async" ref={image} src={src} alt={alt}
        onLoad={event => setRoomForCopy(event.currentTarget.clientWidth >= 100 && event.currentTarget.clientHeight >= 64)}
        onError={() => setFailed(src)}
        style={size ? { width: size, height: size, objectFit: size < 200 ? 'cover' : 'contain' } : undefined} />
    </button>
    {size !== 40 && roomForCopy && <Button className="image-copy" size="small" icon={<CopyOutlined />} title="复制图片"
      aria-label="复制图片" onClick={copy} />}
    <Modal open={zoom > 0} centered destroyOnHidden title={alt || '图片预览'} width="88vw"
      onCancel={() => setZoom(0)} footer={null} className="image-viewer">
      <div className="zoom-body"><img src={src} alt={alt}
        style={{ width: zoom * 100 + '%', height: zoom * 100 + '%', objectFit: 'contain' }} /></div>
      <div className="preview-actions">
        <Button aria-label="缩小" disabled={zoom <= 0.5} icon={<ZoomOutOutlined />} onClick={() => setZoom(zoom - .5)} />
        <Button title="适合窗口" onClick={() => setZoom(1)}>{zoom * 100}%</Button>
        <Button aria-label="放大" disabled={zoom >= 5} icon={<ZoomInOutlined />} onClick={() => setZoom(zoom + .5)} />
        <Button onClick={copy} icon={<CopyOutlined />}>复制图片</Button>
      </div>
    </Modal>
  </span>;
}
