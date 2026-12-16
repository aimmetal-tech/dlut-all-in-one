"use client";

import { Button, Dialog, Empty, Loading, Radio, Tag } from "tdesign-react/lib";
import { RefreshIcon, StarFilledIcon, StarIcon } from "tdesign-icons-react";
import { WebVpnActions } from "@/components/webvpn-link";
import { useDoors, type Filter } from "./use-doors";

const dialogA11y = {
  role: "alertdialog",
  "aria-modal": true,
  "aria-labelledby": "door-confirm-title",
  "aria-describedby": "door-confirm-detail",
};

export default function DoorList() {
  const { list, filter, setFilter, selected, sending, devices, pinned, visible, refresh,
    select, cancel, confirm, togglePin } = useDoors();

  return (
    <>
      <div className="mb-5 flex items-center justify-between gap-3 max-sm:mb-3">
        <h1 className="section-title">我可通行的设备</h1>
        <Button tag="button" theme="default" variant="outline" shape="square" aria-label="刷新设备" title="刷新设备"
          disabled={!list || !!sending || !!selected} icon={<RefreshIcon size={16} />}
          onClick={refresh} />
      </div>
      <div className="surface" aria-busy={!list}>
        {devices.length > 0 && (
          <div className="border-b border-line px-4 py-4 sm:px-6" role="group" aria-label="设备范围">
            <Radio.Group<Filter> theme="button" variant="default-filled" value={filter} onChange={setFilter}
              disabled={!!sending || !!selected}
              options={[
                { label: `置顶 (${pinned.length})`, value: "pinned" },
                { label: `全部 (${devices.length})`, value: "all" },
              ]} />
          </div>
        )}
        {!list ? (
          <div role="status" className="flex justify-center py-20">
            <Loading size="small" text="正在读取门禁设备…" />
          </div>
        ) : "error" in list ? (
          <div className="px-5 py-16 text-center">
            <p role="alert" className="font-medium">{list.error}</p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
              {list.signIn ? <Button href="/login?back=/doors" theme="primary">统一登录</Button> : <WebVpnActions />}
            </div>
          </div>
        ) : !visible.length ? (
          <Empty className="py-16" description={devices.length ? "暂无置顶设备" : "暂无可通行的设备"} />
        ) : (
          <ul className="divide-y divide-line px-4 sm:px-6">
            {visible.map(device => (
              <li key={device.id} className="flex items-center gap-2 py-4 sm:gap-4 sm:py-5">
                {device.canPin && (
                  <Button tag="button" theme="default" variant="text" shape="square" className="shrink-0"
                    title={device.pinned ? "取消置顶" : "置顶"} aria-pressed={device.pinned}
                    aria-label={`${device.pinned ? "取消置顶" : "置顶"} · ${device.name}`}
                    icon={device.pinned ? <StarFilledIcon size={19} className="text-amber-500" /> : <StarIcon size={19} className="text-muted" />}
                    disabled={!!sending || !!selected || !!device.result} loading={!selected && sending === device.id}
                    onClick={() => void togglePin(device)} />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="text-[15px] font-medium wrap-anywhere">{device.name}</span>
                    <Tag theme={device.online ? "success" : "default"} variant="light" size="small">
                      {device.online ? "在线" : "离线"}
                    </Tag>
                  </div>
                  {device.result && (
                    <p role={device.result.failed ? "alert" : "status"}
                      className={`mt-1 text-sm wrap-anywhere ${device.result.failed ? "text-danger" : "text-muted"}`}>
                      {device.result.message}
                    </p>
                  )}
                </div>
                <Button tag="button" theme="primary" className="ml-auto shrink-0" aria-label={`开门 · ${device.name}`}
                  disabled={!!sending || !!device.result || !device.online || !device.canOpen}
                  onClick={() => select(device)}>开门</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Dialog {...dialogA11y} visible={!!selected} placement="center" width="min(416px, calc(100vw - 32px))" theme="warning"
        header={<span id="door-confirm-title">确认开门</span>} closeBtn={false} destroyOnClose
        focusable={{ defaultFocus: "cancel-button", focusTrap: true, focusTriggerAfterClose: true }}
        confirmOnEnter={false} confirmLoading={!!sending}
        confirmBtn={{ content: "确认开门", theme: "primary", tag: "button", disabled: !!sending }}
        cancelBtn={{ content: "取消", tag: "button", disabled: !!sending }}
        onClose={cancel}
        onConfirm={confirm}>
        <p id="door-confirm-detail" className="wrap-anywhere">
          确认后将向「<strong className="font-semibold text-ink">{selected?.name}</strong>」发送实际开门指令，现场人员可能进入。
        </p>
      </Dialog>
    </>
  );
}
