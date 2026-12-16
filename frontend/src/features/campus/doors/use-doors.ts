"use client";

import { useEffect, useRef, useState } from "react";
import { loadDoors, submitDoor, type ListState } from "@/lib/doors/client";
import type { DoorDevice } from "@/lib/doors/types";

export type Filter = "pinned" | "all";

export function useDoors() {
  const [list, setList] = useState<ListState>();
  const [filter, setFilter] = useState<Filter>();
  const [selected, setSelected] = useState<DoorDevice>();
  const [sending, setSending] = useState<string>();
  const [revision, setRevision] = useState(0);
  const submitting = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const result = await loadDoors(signal);
        if (signal.aborted) return;
        setList(result);
        if ("devices" in result) {
          setFilter(current => current ?? (result.devices.some(d => d.pinned) ? "pinned" : "all"));
        }
      } catch {
        if (!signal.aborted) setList({ error: "无法读取门禁设备，请刷新重试。", signIn: false });
      }
    }
    function onVisibilityChange() {
      if (document.hidden) {
        controller.abort();
        setSelected(undefined);
        setFilter(undefined);
        setList(undefined);
      } else {
        setRevision(n => n + 1);
      }
    }
    queueMicrotask(() => {
      if (!signal.aborted && !document.hidden) void load();
    });
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [revision]);

  async function submit(device: DoorDevice, action: "open" | "pin") {
    if (submitting.current || document.hidden) return;
    submitting.current = true;
    setSending(device.id);
    try {
      const next = await submitDoor(devices, device, action);
      // 切换标签时列表会被清空，旧请求不能回填已失效的设备引用。
      setList(current => current === list ? next : current);
    } finally {
      setSending(undefined);
      setSelected(undefined);
      submitting.current = false;
    }
  }

  const devices = list && "devices" in list ? list.devices : [];
  const pinned = devices.filter(device => device.pinned);
  const visible = filter === "pinned" ? pinned : devices;

  function refresh() {
    setList(undefined);
    setRevision(n => n + 1);
  }

  return {
    list, filter, setFilter, selected, sending, devices, pinned, visible, refresh,
    select: setSelected,
    cancel: () => { if (!submitting.current) setSelected(undefined); },
    confirm: () => { if (selected) void submit(selected, "open"); },
    togglePin: (device: DoorDevice) => submit(device, "pin"),
  };
}
