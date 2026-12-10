import { Segmented } from 'antd'
import type { ThumbSize } from '../utils'

interface Props {
  value: ThumbSize
  onChange(size: ThumbSize): void
}

/** 面板 footer 里的预览尺寸切换，两个面板共享同一全局档位 */
export default function ThumbSizePicker({ value, onChange }: Props): React.JSX.Element {
  return (
    <span className="thumb-size-picker">
      <span className="settings-label">预览尺寸</span>
      <Segmented
        size="small"
        value={value}
        options={[
          { label: '小', value: 'small' },
          { label: '中', value: 'medium' },
          { label: '大', value: 'large' }
        ]}
        onChange={(v) => onChange(v as ThumbSize)}
      />
    </span>
  )
}
