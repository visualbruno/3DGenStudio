import { discover } from './discovery.js'
import { createReader } from './client.js'
import { createInventory } from './inventory.js'
export { StudioError } from './client.js'

export class Studio {
  static async connect(options = {}) {
    return new Studio(await discover(options))
  }

  constructor({ origin, mode, version }) {
    this.origin = origin
    this.mode = mode
    this.version = version
    const { projects, assets } = createInventory(createReader(origin))
    this.projects = projects
    this.assets = assets
  }
}
