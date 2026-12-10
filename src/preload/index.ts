import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CompressSettings, ExportReport, ImportReport, Project } from '../shared/types'

const api = {
  platform: process.platform,
  getState: (): Promise<Project[]> => ipcRenderer.invoke('state:get'),
  createProject: (name: string): Promise<Project> => ipcRenderer.invoke('project:create', name),
  renameProject: (id: string, name: string): Promise<void> =>
    ipcRenderer.invoke('project:rename', id, name),
  deleteProject: (id: string): Promise<void> => ipcRenderer.invoke('project:delete', id),
  pickImages: (projectId: string): Promise<ImportReport> =>
    ipcRenderer.invoke('images:pick', projectId),
  importPaths: (projectId: string, paths: string[]): Promise<ImportReport> =>
    ipcRenderer.invoke('images:import', projectId, paths),
  removeImage: (projectId: string, imageId: string): Promise<void> =>
    ipcRenderer.invoke('image:remove', projectId, imageId),
  removeImages: (projectId: string, imageIds: string[]): Promise<void> =>
    ipcRenderer.invoke('images:remove-batch', projectId, imageIds),
  setProjectSettings: (projectId: string, settings: CompressSettings): Promise<void> =>
    ipcRenderer.invoke('project:set-settings', projectId, settings),
  compressImage: (projectId: string, imageId: string): Promise<void> =>
    ipcRenderer.invoke('image:compress', projectId, imageId),
  compressAll: (projectId: string): Promise<void> =>
    ipcRenderer.invoke('project:compress-all', projectId),
  exportImage: (projectId: string, imageId: string): Promise<ExportReport> =>
    ipcRenderer.invoke('image:export', projectId, imageId),
  exportAll: (projectId: string): Promise<ExportReport> =>
    ipcRenderer.invoke('project:export-all', projectId),
  reveal: (rel: string): Promise<void> => ipcRenderer.invoke('shell:reveal', rel),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onState: (cb: (projects: Project[]) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, projects: Project[]): void => cb(projects)
    ipcRenderer.on('state', listener)
    return () => {
      ipcRenderer.removeListener('state', listener)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
