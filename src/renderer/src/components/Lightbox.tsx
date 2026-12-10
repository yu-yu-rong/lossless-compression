import { Modal } from 'antd'
import { CloseOutlined } from '@ant-design/icons'

interface Props {
  src: string
  title: string
  meta: string
  onClose(): void
}

export default function Lightbox({ src, title, meta, onClose }: Props): React.JSX.Element {
  return (
    <Modal
      open
      centered
      footer={null}
      width="fit-content"
      className="lightbox-modal"
      onCancel={onClose}
      closeIcon={<CloseOutlined style={{ color: '#fff', fontSize: 16 }} />}
      styles={{
        content: { background: 'transparent', boxShadow: 'none', padding: 0 },
        body: { padding: 0 },
        mask: { background: 'rgba(0, 0, 0, 0.75)', backdropFilter: 'blur(6px)' }
      }}
    >
      <div className="lightbox-body">
        <img src={src} alt={title} />
        <div className="lightbox-caption">
          <b>{title}</b>
          <span>{meta}</span>
        </div>
      </div>
    </Modal>
  )
}