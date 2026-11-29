import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ApplicationCall, ApplicationState } from '../../api/client'
import { initialState } from '../../state/app'
import { useRecordings } from './useRecordings'

it('prevents manual actions from stopping an automatic scenario recording', () => {
  const call = vi.fn<ApplicationCall>()
  const application: ApplicationState = {
    connection: 'ready', session: 'test', pending: 0, lastRequest: null,
    messages: new Map([['record/state', { type: 'msg', topic: 'record/state', source: 'record',
      payload: { state: 'recording', active: true, recording_id: 'scenario-log', origin: 'scenario',
        events: 0, dropped: 0, detail: '' } }]]),
  }
  let controls: ReturnType<typeof useRecordings>['log'] | undefined
  function Harness() {
    controls = useRecordings(initialState, application, call, null).log
    return null
  }
  renderToStaticMarkup(<Harness />)
  expect(controls).toMatchObject({
    recording: true, automaticRecording: true, replaying: false, canRecord: false, canStopAndSave: false,
  })
  controls!.onRecord()
  controls!.onSave()
  expect(call).not.toHaveBeenCalled()
})
