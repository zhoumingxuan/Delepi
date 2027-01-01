import { useId } from 'react';
import { GrowingTextArea } from './GrowingTextArea';
import { Radio, Typography } from 'antd';
import { RichMarkdown } from './RichMarkdown';
import '../styles/question-choices.css';

export type QuestionChoice = number | 'custom';

interface Props {
  question: string;
  options: string[];
  choice?: QuestionChoice;
  customAnswer: string;
  disabled: boolean;
  error?: string;
  onChoose: (choice: QuestionChoice, text?: string) => void;
  onSubmit: () => void;
}

export function QuestionChoices({ question, options, choice, customAnswer, disabled, error, onChoose, onSubmit }: Props) {
  const title = useId();
  return <div className="assistant-choices"
    onKeyDown={e => {
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (!(e.target as HTMLElement).matches('input, textarea')) return;
      e.preventDefault();
      if (!e.repeat && !disabled) onSubmit();
    }}>
    <div id={title} className="assistant-prompt" aria-live="polite"><RichMarkdown content={question} /></div>
    <Radio.Group orientation="vertical" aria-labelledby={title} value={choice} disabled={disabled}
      onChange={event => onChoose(event.target.value)}>
      {options.map((option, i) => <Radio key={i} value={i}>{option}</Radio>)}
      <Radio value="custom">自行填写</Radio>
    </Radio.Group>
    {choice === 'custom' && <GrowingTextArea autoFocus disabled={disabled} aria-label="自行填写答案"
      placeholder="输入你的答案…" minRows={2} maxRows={5} value={customAnswer}
      onChange={e => onChoose('custom', e.target.value)} />}
    {error && <Typography.Text type="danger" role="alert">{error}</Typography.Text>}
  </div>;
}
