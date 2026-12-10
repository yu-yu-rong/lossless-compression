import type { CompressSettings, ExportReport, ImportReport, Project } from '../shared/types'

export interface AppApi {
  platform: string
  getState(): Promise<Project[]>
  createProject(name: string): Promise<Project>
  renameProject(id: string, name: string): Promise<void>
  deleteProject(id: string): Promise<void>
  pickImages(projectId: string): Promise<ImportReport>
  importPaths(projectId: string, paths: string[]): Promise<ImportReport>
  removeImage(projectId: string, imageId: string): Promise<void>
  removeImages(projectId: string, imageIds: string[]): Promise<void>
  setProjectSettings(projectId: string, settings: CompressSettings): Promise<void>
  compressImage(projectId: string, imageId: string): Promise<void>
  compressAll(projectId: string): Promise<void>
  exportImage(projectId: string, imageId: string): Promise<ExportReport>
  exportAll(projectId: string): Promise<ExportReport>
  reveal(rel: string): Promise<void>
  getPathForFile(file: File): string
  onState(cb: (projects: Project[]) => void): () => void
}

declare global {
  interface Window {
    api: AppApi
  }
}
