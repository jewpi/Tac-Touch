import { isMyFeedbackParts, MY_FEEDBACK_JOINTS, type MyFeedbackPart } from '../../../shared/myFeedback'

const childLink = (joint: Element): string => joint.querySelector('child')?.getAttribute('link') ?? ''
const parentLink = (joint: Element): string => joint.querySelector('parent')?.getAttribute('link') ?? ''

/** Map only independent angular joints from a saved assembly. Older bundles have no map, but keep their
 * original mesh paths, link tree, and shared name prefixes. These identify the supported legacy parts. */
export function resolveMyFeedbackParts(urdf: string, stored?: MyFeedbackPart[]): MyFeedbackPart[] {
  const xml = new DOMParser().parseFromString(urdf, 'text/xml')
  if (xml.documentElement.tagName !== 'robot' || xml.querySelector('parsererror')) return []

  const elements = [...xml.documentElement.children]
  const links = new Map(elements.filter((element) => element.tagName === 'link').map((element) => [element.getAttribute('name') ?? '', element]))
  const jointElements = elements.filter((element) => element.tagName === 'joint')
  const joints = new Map(jointElements.map((element) => [element.getAttribute('name') ?? '', element]))
  if (joints.size !== jointElements.length) return []

  const independentAngle = (name: string): boolean => {
    const joint = joints.get(name)
    return !!joint && ['revolute', 'continuous'].includes(joint.getAttribute('type') ?? '') && !joint.querySelector('mimic') &&
      links.has(parentLink(joint)) && links.has(childLink(joint))
  }

  if (stored !== undefined) {
    return isMyFeedbackParts(stored) ? stored.filter((part) => Object.values(part.joints).every(independentAngle)) : []
  }

  const meshAt = (link: string, file: string): boolean =>
    [...(links.get(link)?.querySelectorAll('visual mesh') ?? [])].some((mesh) => mesh.getAttribute('filename') === file)

  const result: MyFeedbackPart[] = []
  for (const model of ['nova2', 'ag95'] as const) {
    const names = MY_FEEDBACK_JOINTS[model]
    for (const candidate of joints.keys()) {
      if (!candidate.endsWith(names[0])) continue
      const prefix = candidate.slice(0, -names[0].length)
      if (prefix && !prefix.endsWith('_')) continue
      const mapping = Object.fromEntries(names.map((name) => [name, `${prefix}${name}`]))
      if (!Object.values(mapping).every(independentAngle)) continue

      if (model === 'nova2') {
        if (!meshAt(`${prefix}base_link`, 'meshes/nova2/base_link.STL') || !names.every((name, index) => {
          const joint = joints.get(`${prefix}${name}`)!
          const parent = `${prefix}${index === 0 ? 'base_link' : `Link${index}`}`
          const child = `${prefix}Link${index + 1}`
          return parentLink(joint) === parent && childLink(joint) === child && meshAt(child, `meshes/nova2/Link${index + 1}.STL`)
        })) continue
      } else {
        const joint = joints.get(candidate)!
        const paired = joints.get(`${prefix}gripper_finger2_joint`)
        const base = `${prefix}gripper_base_link`
        if (!paired || paired.querySelector('mimic')?.getAttribute('joint') !== candidate ||
            parentLink(joint) !== base || parentLink(paired) !== base || !meshAt(base, 'meshes/ag95/base_link.STL') ||
            !meshAt(childLink(joint), 'meshes/ag95/crank_Link.STL') || !meshAt(childLink(paired), 'meshes/ag95/crank_Link.STL')) continue
      }
      result.push({ model, joints: mapping })
    }
  }
  return isMyFeedbackParts(result) ? result : []
}
