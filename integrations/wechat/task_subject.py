"""Shared, deterministic normalization for source messages and TickTick task titles."""
from __future__ import annotations

import re


_SOURCE_STOP_WORDS = re.compile(
    r"请于|请(?:大家|同学们|各位)?|各位|同学们|大家|务必|记得|尽快|及时|按时|完成|提交|上交|"
    r"截止(?:时间|日期)?|前|原定|现|现在|改为|改到|延期|推迟|延后|顺延|提前|调整|变更|"
    r"取消|作废|撤销|更正|修正|补充|通知|提醒|安排|要求|之前|此前|本次|此次|请看|如下|"
    r"截止前|之前|\bddl\b|\bdeadline\b",
    re.I,
)
_TICKTICK_STOP_WORDS = re.compile(
    r"请于|请在|请(?:大家|同学们|各位)?|各位|同学们|大家|务必|记得|尽快|及时|按时|完成|提交|上交|"
    r"截止(?:时间|日期)?|原定|现在|现|改为|改到|延期|推迟|延后|顺延|提前|调整|变更|取消|"
    r"作废|撤销|更正|修正|补充|通知|提醒|安排|要求|之前|此前|本次|此次|请看|如下|截止前|"
    r"\bddl\b|\bdeadline\b",
    re.I,
)
_RELATIVE_DATE_WORDS = re.compile(
    r"大后天|后天|明天|明日|明晚|今天|今日|今晚|"
    r"下(?:周末|星期末|礼拜末|周|星期|礼拜)[一二三四五六日天]?(?:之前|前)?|"
    r"(?:本|这)(?:周末|星期末|礼拜末|周|星期|礼拜)[一二三四五六日天]?(?:之前|前)?|"
    r"周末|周[一二三四五六日天](?:之前|前)?|星期[一二三四五六日天](?:之前|前)?|礼拜[一二三四五六日天](?:之前|前)?|"
    r"(?:下个月底|下月末|本月底|本月末|这月末|(?<!下个)(?<!下)月底|本月|这月)|"
    r"\d{1,3}\s*天后(?:之前|前)?|\d{1,2}\s*周后|\d{1,2}\s*个工作日后"
)


def normalize_task_subject(value: object, *, strip_review_prefix: bool = False) -> str:
    """Remove deadline and announcement boilerplate before matching task subjects.

    Source-message and existing-task normalization share one implementation.
    The small prefix/stop-word differences are explicit to preserve each
    caller's established behavior.
    """
    text = str(value or "").casefold()
    if strip_review_prefix:
        text = re.sub(r"^【(?:取消|改期|更正)通知待审核】", "", text)
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", " ", text)
    text = re.sub(r"(?<!\d)1[3-9]\d{9}(?!\d)", " ", text)
    text = re.sub(r"20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:之前|前)?", " ", text)
    text = re.sub(r"\d{1,2}月\d{1,2}日?(?:之前|前)?", " ", text)
    text = _RELATIVE_DATE_WORDS.sub(" ", text)
    stop_words = _TICKTICK_STOP_WORDS if strip_review_prefix else _SOURCE_STOP_WORDS
    text = stop_words.sub(" ", text)
    return re.sub(r"[\W_]+", "", text, flags=re.UNICODE)[:80]
