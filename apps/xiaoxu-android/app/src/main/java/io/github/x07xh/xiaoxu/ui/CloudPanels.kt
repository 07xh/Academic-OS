package io.github.x07xh.xiaoxu.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material.icons.outlined.School
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.automirrored.outlined.MenuBook
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.EmojiEvents
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.Icon
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.x07xh.xiaoxu.data.CloudClient
import io.github.x07xh.xiaoxu.data.CloudUiState
import io.github.x07xh.xiaoxu.data.PlatformConnection
import kotlinx.coroutines.launch

/** Trusted owner cloud status is independent of the existing local official-page reader. */
private fun connectionStatusLabel(connection: PlatformConnection?): String = when {
    connection == null -> "尚未取得真实连接状态"
    connection.sessionState == "expired" -> "学校登录已过期"
    connection.sessionState == "unreadable" -> "学校会话无法验证，需重新授权"
    connection.sessionState == "review_pending" -> "本人课表等待核对"
    connection.sessionState == "active" && connection.verified ->
        "已建立本人授权和可信读取记录"
    connection.sessionState == "active" -> "已有学校会话，个人数据尚未验收"
    else -> "未连接本人学校账号"
}

/**
 * Cloud task creation only. The canonical saved-task list and its freshness/source
 * badges are rendered exactly once by RealAcademicTaskHub, never duplicated here.
 * This editor does not infer school homework submission or change the owner session.
 */
@Composable
fun CloudTaskEditor(client: CloudClient) {
    val state = client.state
    val scope = rememberCoroutineScope()
    var title by rememberSaveable { mutableStateOf("") }
    XiaoxuCard {
        Text("新增校序云端任务", style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold, color = XiaoxuPalette.Ink)
        if (!state.authenticated) {
            Text("云端未连接。请在「我的 → 数据连接」授权后新增；本机待办不受影响。",
                style = MaterialTheme.typography.bodySmall, color = XiaoxuPalette.Ink2)
        } else {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it.take(120) },
                label = { Text("任务标题") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            Button(
                enabled = title.isNotBlank() && !state.busy,
                onClick = {
                    val value = title.trim()
                    if (value.isNotEmpty()) {
                        scope.launch { if (client.addCloudTask(value)) title = "" }
                    }
                },
                modifier = Modifier.fillMaxWidth()
            ) { Text("保存至云端") }
        }
        if (state.privateError != null) {
            Text(state.privateError, style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error)
        }
        Text("保存后的任务显示在上方统一任务列表；个人完成标记不等于学校已提交。",
            style = MaterialTheme.typography.labelSmall, color = XiaoxuPalette.Ink2)
    }
}

@Composable
fun ConnectionsPanel(
    client: CloudClient, openWebsite: () -> Unit,
    openLocalSchool: (String) -> Unit, startSchoolAuthorization: (String) -> Unit,
    recentImport: LocalSchoolImportReceipt? = null
) {
    val state = client.state
    val scope = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    var foreground by remember(lifecycleOwner) {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) foreground = true
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP)
                foreground = false
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    // Account credentials stay transient and are never persisted in Compose state storage.
    var authEmail by remember { mutableStateOf("") }
    var authPassword by remember { mutableStateOf("") }
    var authPasswordConfirm by remember { mutableStateOf("") }
    var authDisplayName by remember { mutableStateOf("") }
    var authMode by rememberSaveable { mutableStateOf("signin") }
    var authFormError by remember { mutableStateOf<String?>(null) }
    var cloudAdvanced by rememberSaveable { mutableStateOf(false) }

    // Native and cloud content each have one implementation; only layout adapts.
    val localConnections: @Composable () -> Unit = {
        ProfileHeroCard(state = state)
        LocalSchoolConnectionPanel(
            openLocal = openLocalSchool,
            recentImport = recentImport
        )
    }
    val cloudConnections: @Composable () -> Unit = {
        CloudAuthorizationSection(
            client = client,
            state = state,
            scope = scope,
            foreground = foreground,
            email = authEmail,
            password = authPassword,
            passwordConfirm = authPasswordConfirm,
            displayName = authDisplayName,
            authMode = authMode,
            formError = authFormError,
            onEmailChange = { authEmail = it.take(254) },
            onPasswordChange = {
                authPassword = it.take(if (client.emailAuthEnabled) 128 else 256)
                authFormError = if (authMode == "signup" && authPasswordConfirm.isNotEmpty() &&
                    authPassword != authPasswordConfirm) "两次输入的密码不一致。" else null
            },
            onPasswordConfirmChange = {
                authPasswordConfirm = it.take(128)
                authFormError = if (authPasswordConfirm.isNotEmpty() &&
                    authPassword != authPasswordConfirm) "两次输入的密码不一致。" else null
            },
            onDisplayNameChange = { authDisplayName = it.take(80) },
            onAuthModeChange = {
                authMode = it
                authPassword = ""
                authPasswordConfirm = ""
                authFormError = null
            },
            onFormErrorChange = { authFormError = it },
            openLocalSchool = openLocalSchool,
            startSchoolAuthorization = startSchoolAuthorization,
            openWebsite = openWebsite,
            cloudAdvanced = cloudAdvanced,
            onToggleAdvanced = { cloudAdvanced = !cloudAdvanced }
        )
    }

    BoxWithConstraints(Modifier.fillMaxWidth()) {
        if (maxWidth >= 600.dp) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(18.dp),
                verticalAlignment = Alignment.Top
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(XiaoxuSpacing.section)
                ) {
                    localConnections()
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(XiaoxuSpacing.section)
                ) {
                    cloudConnections()
                }
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(XiaoxuSpacing.section)) {
                localConnections()
                // One shared gap between the native and cloud connection regions.
                cloudConnections()
            }
        }
    }
}

/**
 * 账号头图：渐变蓝卡 + 通用头像 + 真实会话状态 + 三格真实指标。
 *
 * 没有真实头像来源（学校头像接口未接入、云端也不保存头像），因此只用通用人形图标，
 * 不画虚构头像、不编造学号；三格数字全部来自 CloudUiState 已有字段。
 */
@Composable
private fun ProfileHeroCard(state: CloudUiState) {
    val connectedPlatforms = state.platforms.count { it.sessionState == "active" }
    val platformCaption = when {
        !state.authenticated -> "—"
        !state.connectionsFresh -> "待核验"
        else -> "$connectedPlatforms/3"
    }
    val taskCaption = when {
        !state.authenticated -> "—"
        state.tasksFresh -> state.tasks.size.toString()
        state.tasks.isEmpty() -> "—"
        else -> state.tasks.size.toString() + "（快照）"
    }
    // Real account state without a fabricated avatar, name, school or demo numbers.
    XiaoxuCard(contentPadding = 14.dp) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier.size(44.dp).clip(RoundedCornerShape(14.dp))
                    .background(XiaoxuPalette.BrandSoft),
                contentAlignment = Alignment.Center
            ) {
                Icon(Icons.Outlined.PersonOutline,
                    contentDescription = "通用头像（未接入真实头像）",
                    tint = XiaoxuPalette.BrandDeep, modifier = Modifier.size(24.dp))
            }
            Spacer(Modifier.width(12.dp))
            Text("校序账户", style = MaterialTheme.typography.titleMedium,
                color = XiaoxuPalette.Ink, modifier = Modifier.weight(1f))
            SourceBadge(
                text = when {
                    !state.authenticated -> "未连接"
                    !state.connectionsFresh -> "待核验"
                    else -> "已连接"
                },
                tone = when {
                    !state.authenticated -> XiaoxuTone.Neutral
                    !state.connectionsFresh -> XiaoxuTone.Warning
                    else -> XiaoxuTone.Success
                }
            )
        }
        HorizontalDivider(color = XiaoxuPalette.Line, thickness = 0.5.dp)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            ProfileMetric(label = "学校平台", value = platformCaption,
                modifier = Modifier.weight(1f))
            ProfileMetric(label = "云端任务", value = taskCaption,
                modifier = Modifier.weight(1f))
        }
    }
}

@Composable
private fun ProfileMetric(label: String, value: String, modifier: Modifier = Modifier) {
    // 数字直接排在唯一的账户玻璃卡中，不再叠加三张灰底小卡。
    Column(
        modifier = modifier.padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        Text(value, style = MaterialTheme.typography.titleMedium,
            color = XiaoxuPalette.Ink, maxLines = 1,
            overflow = TextOverflow.Ellipsis)
        Text(label, style = MaterialTheme.typography.labelSmall,
            color = XiaoxuPalette.Ink2, maxLines = 1,
            overflow = TextOverflow.Ellipsis)
    }
}

/**
 * 云端可选授权：默认收起，展开后是登录 / 刷新 / 退出，三张平台状态卡与设置行。
 * 平台状态只陈述真实字段，不把"有会话"写成"已核验"。
 */
@Composable
private fun CloudAuthorizationSection(
    client: CloudClient,
    state: CloudUiState,
    scope: kotlinx.coroutines.CoroutineScope,
    foreground: Boolean,
    email: String,
    password: String,
    passwordConfirm: String,
    displayName: String,
    authMode: String,
    formError: String?,
    onEmailChange: (String) -> Unit,
    onPasswordChange: (String) -> Unit,
    onPasswordConfirmChange: (String) -> Unit,
    onDisplayNameChange: (String) -> Unit,
    onAuthModeChange: (String) -> Unit,
    onFormErrorChange: (String?) -> Unit,
    openLocalSchool: (String) -> Unit,
    startSchoolAuthorization: (String) -> Unit,
    openWebsite: () -> Unit,
    cloudAdvanced: Boolean,
    onToggleAdvanced: () -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionHeader(
            title = "云端同步",
            actionLabel = "管理",
            onAction = onToggleAdvanced
        )
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                if (state.authenticated) "校序云端已连接" else "校序云端未连接",
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium,
                color = XiaoxuPalette.Ink2
            )
            SourceBadge(
                text = if (state.authenticated) "已连接" else "未连接",
                tone = if (state.authenticated) XiaoxuTone.Success else XiaoxuTone.Neutral
            )
        }
        if (cloudAdvanced) XiaoxuBottomSheet(
            title = "云端同步与授权",
            onDismiss = onToggleAdvanced,
            cancelLabel = "关闭"
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(RoundedCornerShape(11.dp))
                            .background(XiaoxuPalette.BrandSoft),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Cloud,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                            tint = XiaoxuPalette.BrandDeep
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "校序安全连接",
                            style = MaterialTheme.typography.titleSmall,
                            color = XiaoxuPalette.Ink
                        )
                        Text(
                            text = state.authMessage,
                            style = MaterialTheme.typography.labelSmall,
                            color = XiaoxuPalette.Ink3
                        )
                    }
                    SourceBadge(
                        text = if (state.authenticated) "已连接" else "未连接",
                        tone = if (state.authenticated) XiaoxuTone.Success else XiaoxuTone.Neutral
                    )
                }
                if (!state.authenticated) {
                    if (!client.emailAuthEnabled) {
                        OutlinedTextField(
                            value = password,
                            onValueChange = onPasswordChange,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("校序个人口令（不是学校密码）") },
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            singleLine = true
                        )
                        PrimaryAction(
                            label = if (state.signingIn) "正在连接" else "连接校序云端",
                            enabled = password.isNotBlank() && !state.signingIn
                        ) {
                            val submitted = password
                            onPasswordChange("")
                            scope.launch { client.signIn(submitted) }
                        }
                    } else {
                    if (authMode == "signup") {
                        OutlinedTextField(
                            value = displayName,
                            onValueChange = onDisplayNameChange,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("显示名称") },
                            singleLine = true
                        )
                    }
                    OutlinedTextField(
                        value = email,
                        onValueChange = onEmailChange,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("邮箱") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                        singleLine = true
                    )
                    if (authMode != "forgot") {
                        OutlinedTextField(
                            value = password,
                            onValueChange = onPasswordChange,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text(if (authMode == "signup") "设置密码（至少 12 位）" else "密码") },
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            singleLine = true
                        )
                    }
                    if (authMode == "signup") {
                        OutlinedTextField(
                            value = passwordConfirm,
                            onValueChange = onPasswordConfirmChange,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("确认密码") },
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            singleLine = true
                        )
                    }
                    if (formError != null) {
                        Text(formError, color = XiaoxuPalette.Danger,
                            style = MaterialTheme.typography.bodySmall)
                    }
                    when (authMode) {
                        "signup" -> PrimaryAction(
                            label = if (state.signingIn) "正在创建账户" else "创建账户",
                            enabled = email.contains("@") && displayName.isNotBlank() &&
                                password.length >= 12 && password == passwordConfirm && !state.signingIn
                        ) {
                            val nameValue = displayName
                            val emailValue = email
                            val passwordValue = password
                            onPasswordChange("")
                            onPasswordConfirmChange("")
                            onFormErrorChange(null)
                            scope.launch {
                                if (client.signUp(nameValue, emailValue, passwordValue)) {
                                    onAuthModeChange("signin")
                                }
                            }
                        }
                        "forgot" -> PrimaryAction(
                            label = if (state.signingIn) "正在发送" else "发送密码重置邮件",
                            enabled = email.contains("@") && !state.signingIn
                        ) {
                            scope.launch { client.requestPasswordReset(email) }
                        }
                        else -> PrimaryAction(
                            label = if (state.signingIn) "正在登录" else "登录校序云端",
                            enabled = email.contains("@") && password.isNotBlank() && !state.signingIn
                        ) {
                            val emailValue = email
                            val passwordValue = password
                            onPasswordChange("")
                            scope.launch { client.signIn(emailValue, passwordValue) }
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        when (authMode) {
                            "signup" -> TextButton(onClick = { onAuthModeChange("signin") }) {
                                Text("已有账户？返回登录")
                            }
                            "forgot" -> TextButton(onClick = { onAuthModeChange("signin") }) {
                                Text("返回登录")
                            }
                            else -> {
                                TextButton(onClick = { onAuthModeChange("signup") }) {
                                    Text("注册账户")
                                }
                                TextButton(onClick = { onAuthModeChange("forgot") }) {
                                    Text("忘记密码")
                                }
                            }
                        }
                    }
                    if (authMode == "signup") {
                        Text("注册后需要验证邮箱才能登录。密码长度为 12–128 位。",
                            style = MaterialTheme.typography.labelSmall,
                            color = XiaoxuPalette.Ink3)
                    } else if (authMode == "forgot") {
                        Text("如果邮箱已注册，系统会发送一次性密码重置链接。",
                            style = MaterialTheme.typography.labelSmall,
                            color = XiaoxuPalette.Ink3)
                    } else {
                        TextButton(
                            enabled = email.contains("@") && !state.signingIn,
                            onClick = { scope.launch { client.resendVerificationEmail(email) } }
                        ) { Text("重新发送验证邮件") }
                    }
                    }
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        PrimaryAction(
                            label = "刷新云端数据",
                            enabled = !state.busy,
                            modifier = Modifier.weight(1f)
                        ) { scope.launch { client.refresh() } }
                        SecondaryAction(
                            label = "退出云端",
                            enabled = !state.busy,
                            modifier = Modifier.weight(1f)
                        ) { scope.launch { client.signOut() } }
                    }
                    if (state.lastSyncAt != null) {
                        Text(
                            text = "最近读取校序云端：" + state.lastSyncAt,
                            style = MaterialTheme.typography.labelSmall,
                            color = XiaoxuPalette.Ink3
                        )
                    }
                }
            }

            Text(
                text = "云端学校授权",
                style = MaterialTheme.typography.titleSmall,
                color = XiaoxuPalette.Ink,
                modifier = Modifier.padding(top = 4.dp)
            )
            Text(
                text = "仅用于云端可信同步。本机读取和云端授权是不同的数据来源。",
                style = MaterialTheme.typography.labelSmall,
                color = XiaoxuPalette.Ink3
            )

            val providerIcons = mapOf(
                "ncwu" to Icons.Outlined.School,
                "chaoxing" to Icons.AutoMirrored.Outlined.MenuBook,
                "second_class" to Icons.Outlined.EmojiEvents
            )
            for ((id, title) in listOf(
                "ncwu" to "青果教务",
                "chaoxing" to "学习通",
                "second_class" to "第二课堂")) {
                PlatformStatusCard(
                    id = id,
                    title = title,
                    icon = providerIcons[id] ?: Icons.Outlined.Cloud,
                    client = client,
                    state = state,
                    scope = scope,
                    openLocalSchool = openLocalSchool,
                    startSchoolAuthorization = startSchoolAuthorization
                )
            }
            if (state.privateError != null) {
                Text(
                    text = state.privateError,
                    color = XiaoxuPalette.Danger,
                    style = MaterialTheme.typography.bodySmall
                )
            }
            SettingRow(
                icon = Icons.AutoMirrored.Outlined.OpenInNew,
                title = "网页备用连接 / 诊断",
                subtitle = "在学校官网或校序网页端完成连接与诊断",
                onClick = openWebsite
            )
            Text(
                text = "本机官网读取仅保存当前可见记录，不等于校序云端授权或官方完整作业同步。",
                color = XiaoxuPalette.Ink3,
                style = MaterialTheme.typography.labelSmall
            )
        }
    }
}

/** 平台状态卡：图标 + 名称 + 真实状态 + 主次动作；次要动作收进设置行。 */
@Composable
private fun PlatformStatusCard(
    id: String,
    title: String,
    icon: ImageVector,
    client: CloudClient,
    state: CloudUiState,
    scope: kotlinx.coroutines.CoroutineScope,
    openLocalSchool: (String) -> Unit,
    startSchoolAuthorization: (String) -> Unit
) {
    val platform = state.platforms.firstOrNull { it.id == id }
    val canRead = state.authenticated && state.connectionsFresh &&
        platform?.sessionState == "active"
    val refreshing = state.schoolSyncBusyProvider == id || (id == "chaoxing" && state.busy)
    val cloudChaoxingCount = state.tasks.count { it.provider == "chaoxing" }
    val statusTone = when {
        !state.authenticated -> XiaoxuTone.Neutral
        id == "chaoxing" -> if (state.tasksFresh) XiaoxuTone.Brand else XiaoxuTone.Warning
        !state.connectionsFresh -> XiaoxuTone.Warning
        platform?.verified == true -> XiaoxuTone.Success
        else -> XiaoxuTone.Neutral
    }
    var expanded by rememberSaveable(id) { mutableStateOf(false) }
    val rotation by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = tween(XiaoxuMotion.SelectionMs),
        label = "platform-glass-chevron"
    )
    XiaoxuCard(contentPadding = 14.dp) {
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)
                .clickable(role = Role.Button,
                    onClickLabel = if (expanded) "收起${title}授权操作" else "展开${title}授权操作",
                    onClick = { expanded = !expanded }),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(statusTone.containerColor),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    modifier = Modifier.size(19.dp),
                    tint = statusTone.contentColor
                )
            }
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleSmall,
                    color = XiaoxuPalette.Ink,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    text = when {
                        !state.authenticated -> "请先连接校序云端"
                        id == "chaoxing" -> if (state.tasksFresh)
                            "云端已保存 $cloudChaoxingCount 条任务" else "已有云端任务待刷新"
                        !state.connectionsFresh -> "本次无法核验连接状态；缓存仅供参考，请刷新重试"
                        else -> connectionStatusLabel(platform)
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = XiaoxuPalette.Ink3,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Spacer(Modifier.width(8.dp))
            SourceBadge(
                text = when {
                    !state.authenticated -> "云端未连接"
                    id == "chaoxing" -> if (state.tasksFresh) "已读取云端记录" else "待刷新"
                    !state.connectionsFresh -> "状态待刷新"
                    platform?.verified == true && id == "ncwu" -> "教务会话有效"
                    platform?.verified == true -> "已核验读取"
                    platform?.sessionState == "active" -> "尚未核验数据"
                    else -> "未连接"
                },
                tone = statusTone
            )
            Icon(
                Icons.Outlined.ExpandMore, contentDescription = null,
                tint = XiaoxuPalette.Ink2,
                modifier = Modifier.size(20.dp).rotate(rotation)
            )
        }
        AnimatedVisibility(
            visible = expanded,
            enter = expandVertically(animationSpec = tween(XiaoxuMotion.SelectionMs)) +
                fadeIn(animationSpec = tween(XiaoxuMotion.SelectionMs)),
            exit = shrinkVertically(animationSpec = tween(XiaoxuMotion.SelectionMs)) +
                fadeOut(animationSpec = tween(XiaoxuMotion.SelectionMs))
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (id != "chaoxing" && state.connectionsFresh && platform?.verified == true &&
            platform.lastSuccessAt != null) {
            Text(
                text = (if (id == "ncwu") "上次连接记录：" else "上次可信读取：") + platform.lastSuccessAt,
                style = MaterialTheme.typography.labelSmall,
                color = XiaoxuPalette.Ink3
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SecondaryAction(
                label = when {
                    refreshing -> "正在读取…"
                    id == "chaoxing" -> "刷新已保存任务"
                    id == "ncwu" -> "成绩读取待接入"
                    else -> "刷新本人数据"
                },
                // The old ncwu sync path refreshes a server timetable, NOT grades.
                // Keep school authorization, but do not send the imported schedule to cloud.
                enabled = id != "ncwu" &&
                    (if (id == "chaoxing") state.authenticated else canRead) && !state.busy &&
                    state.schoolSyncBusyProvider == null,
                modifier = Modifier.weight(1f)
            ) {
                scope.launch {
                    if (id == "chaoxing") client.refreshPrivate()
                    else client.syncAuthorizedSchool(id)
                }
            }
            PrimaryAction(
                label = if (id == "chaoxing") "读取本人任务"
                    else if (id == "second_class") "学校官方授权" else when (platform?.sessionState) {
                    "expired", "unreadable" -> "重新授权"
                    "active" -> "管理授权"
                    else -> "连接账号"
                },
                enabled = id in setOf("chaoxing", "second_class") || client.ownerSessionBinding() != null,
                modifier = Modifier.weight(1f)
            ) {
                if (id in setOf("chaoxing", "second_class")) openLocalSchool(id)
                else startSchoolAuthorization(id)
            }
        }
        // Reuse the native school reader for one-phone users.
        // Local visible records remain separate from verified cloud sync.
        if (id == "second_class") {
            SettingRow(
                icon = Icons.Outlined.School,
                title = "本机打开第二课堂官网",
                subtitle = "在本机浏览器读取当前可见记录，不经过云端",
                onClick = { openLocalSchool(id) }
            )
        }

        if (state.schoolSyncResultProvider == id && state.schoolSyncMessage != null) {
            Text(
                text = state.schoolSyncMessage,
                style = MaterialTheme.typography.bodySmall,
                color = XiaoxuPalette.Ink3
            )
        }
            }
        }
    }
}

/** 分组设置行：图标 + 标题 + 说明 + 右侧箭头，整行 48dp 可点。 */
@Composable
private fun SettingRow(
    icon: ImageVector,
    title: String,
    subtitle: String? = null,
    enabled: Boolean = true,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(XiaoxuRadius.tile))
            .clickable(enabled = enabled, onClick = onClick, role = Role.Button)
            .padding(vertical = 6.dp)
            .semantics(mergeDescendants = true) { contentDescription = title },
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(XiaoxuPalette.SurfaceAlt),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = if (enabled) XiaoxuPalette.Ink2 else XiaoxuPalette.Ink3
            )
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge,
                color = if (enabled) XiaoxuPalette.Ink else XiaoxuPalette.Ink3,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
            if (subtitle != null) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = XiaoxuPalette.Ink3,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        Icon(
            Icons.Outlined.ChevronRight,
            contentDescription = null,
            modifier = Modifier.size(18.dp),
            tint = XiaoxuPalette.Ink3
        )
    }
}

/** 主操作：实心主色，48dp；不可用时降透明度但仍说明原因由上方文案承担。 */
@Composable
private fun PrimaryAction(
    label: String,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(if (enabled) XiaoxuPalette.Brand else XiaoxuPalette.Brand.copy(alpha = 0.35f))
            .clickable(enabled = enabled, onClick = onClick, role = Role.Button)
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            color = Color.White,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

/** 次操作：描边，48dp；与主操作并排时不抢视觉。 */
@Composable
private fun SecondaryAction(
    label: String,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    Box(
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(14.dp))
            .border(XiaoxuSpacing.glassStroke, XiaoxuPalette.GlassBorder, RoundedCornerShape(14.dp))
            .clickable(enabled = enabled, onClick = onClick, role = Role.Button)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            color = if (enabled) XiaoxuPalette.Ink2 else XiaoxuPalette.Ink3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}
