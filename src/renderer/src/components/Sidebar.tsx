import { useEffect, useRef, useState } from 'react'
import { Button, Empty, Input, Menu, Tag, Typography } from 'antd'
import type { InputRef, MenuProps } from 'antd'
import { DeleteOutlined, FolderOutlined, PlusOutlined } from '@ant-design/icons'
import type { Project } from '@shared/types'
import logo from '../assets/logo.png'

interface Props {
  projects: Project[]
  activeId: string | null
  renamingId: string | null
  onSelect(id: string): void
  onCreate(): void
  onStartRename(id: string): void
  onRename(id: string, name: string): void
  onCancelRename(): void
  onDelete(id: string): void
}

function RenameInput({
  initial,
  onCommit,
  onCancel
}: {
  initial: string
  onCommit(name: string): void
  onCancel(): void
}): React.JSX.Element {
  const [value, setValue] = useState(initial)
  const ref = useRef<InputRef>(null)
  useEffect(() => {
    ref.current?.focus({ cursor: 'all' })
  }, [])
  return (
    <Input
      ref={ref}
      size="small"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onPressEnter={() => onCommit(value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel()
      }}
      onBlur={() => onCommit(value)}
    />
  )
}

export default function Sidebar({
  projects,
  activeId,
  renamingId,
  onSelect,
  onCreate,
  onStartRename,
  onRename,
  onCancelRename,
  onDelete
}: Props): React.JSX.Element {
  const items: MenuProps['items'] = projects.map((p) => ({
    key: p.id,
    icon: <FolderOutlined />,
    label:
      renamingId === p.id ? (
        <RenameInput
          initial={p.name}
          onCommit={(name) => onRename(p.id, name)}
          onCancel={onCancelRename}
        />
      ) : (
        <span
          className="project-label"
          title="双击重命名"
          onDoubleClick={(e) => {
            e.stopPropagation()
            onStartRename(p.id)
          }}
        >
          <span className="project-name">{p.name}</span>
          <span className="project-count">{p.images.length}</span>
          <Button
            className="project-delete"
            type="text"
            size="small"
            danger
            title="删除项目"
            icon={<DeleteOutlined />}
            onClick={(e) => {
              e.stopPropagation()
              onDelete(p.id)
            }}
          />
        </span>
      )
  }))

  return (
    <aside className="sidebar">
      <div className="sidebar-title drag-region">
        <img className="sidebar-logo" src={logo} alt="图鸭" draggable={false} />
        <Typography.Text strong style={{ fontSize: 14, whiteSpace: 'nowrap' }}>
          图鸭
        </Typography.Text>
        <Tag
          color="success"
          bordered={false}
          style={{ margin: 0, borderRadius: 20, fontSize: 10, paddingInline: 6, whiteSpace: 'nowrap' }}
        >
          徐璐定制版
        </Tag>
      </div>
      <div className="sidebar-section">
        <span>项目</span>
        <Button
          type="text"
          size="small"
          title="新建项目"
          icon={<PlusOutlined />}
          onClick={onCreate}
        />
      </div>
      <nav className="project-list">
        {projects.length > 0 ? (
          <Menu
            mode="inline"
            items={items}
            selectedKeys={activeId ? [activeId] : []}
            onClick={({ key }) => onSelect(key)}
            style={{ background: 'transparent', borderInlineEnd: 'none' }}
          />
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <>
                还没有项目
                <br />
                点击右上角 + 新建
              </>
            }
            style={{ marginTop: 32 }}
          />
        )}
      </nav>
      <div className="sidebar-footer">支持 PNG / JPEG / WebP</div>
    </aside>
  )
}