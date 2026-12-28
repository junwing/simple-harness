import { useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';

export interface ComposerProps {
  disabled: boolean;
  running: boolean;
  onSend: (input: string) => void;
  onStop: () => void;
}

export function Composer({ disabled, running, onSend, onStop }: ComposerProps) {
  const [value, setValue] = useState('');
  const composingRef = useRef(false);

  const submit = () => {
    if (disabled || running || value.trim() === '') {
      return;
    }
    onSend(value);
    setValue('');
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) {
      return;
    }
    if (composingRef.current || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    submit();
  };

  return (
    <form className="composer" onSubmit={handleSubmit}>
      <textarea
        className="composer-input"
        rows={2}
        placeholder={running ? '运行中…' : '输入消息，Enter 发送，Shift+Enter 换行'}
        value={value}
        disabled={disabled || running}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
      />
      {running ? (
        <button className="danger-button" type="button" onClick={onStop}>
          停止
        </button>
      ) : (
        <button
          className="primary-button"
          type="submit"
          disabled={disabled || value.trim() === ''}
        >
          发送
        </button>
      )}
    </form>
  );
}
