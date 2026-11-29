package com.tyust.course.ui.route

import com.tyust.course.ui.theme.moduleEntrance
import com.tyust.course.ui.theme.ModuleMotion

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.FilterList
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.tyust.course.academic.*
import com.tyust.course.manager.UserManager
import com.tyust.course.model.Course
import com.tyust.course.model.SchoolConfig
import com.tyust.course.ui.screen.CourseListScreen
import com.tyust.course.ui.screen.SelectedCoursesScreen
import com.tyust.course.ui.system.*
import com.tyust.course.ui.system.glass.LiquidActionGroup
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job

@Composable
fun AcademicCourseListRoute(school: SchoolConfig, isActive: Boolean = true) {
    val providerRevision by com.tyust.course.academic.plugin.AcademicProviderRegistry.revision.collectAsState()
    val provider = remember(school, providerRevision) {
        com.tyust.course.academic.plugin.AcademicProviderRegistry.operationProvider(school, "selection.courses")?.digest.orEmpty()
    }
    val account = UserManager.getInstance().currentAccountStorageKey
    val session by UserManager.getInstance().sessionState.state.collectAsState()
    key(account, provider, session.token) { AcademicCourseListContent(school, "$account:$provider:${session.token}", isActive) }
}

@Composable
private fun AcademicCourseListContent(school: SchoolConfig, cacheKey: String, isActive: Boolean) {
    if (!com.tyust.course.academic.plugin.AcademicProviderRegistry.hasCapability(school, "selection.courses")) {
        ReportInitialPageReady()
        AcademicCapabilityUnavailable("课程", "该学校尚未适配选课查询"); return
    }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val account = UserManager.getInstance().currentAccountStorageKey
    val sessions = UserManager.getInstance().sessionState
    val session by sessions.state.collectAsState()
    val expectedSession = session.token
    var tab by rememberSaveable(account) { mutableIntStateOf(0) }
    var selectedCategory by rememberSaveable(account) { mutableStateOf("") }
    val browser by rememberPageData("academic.browser.$cacheKey") { AcademicCourseBridge.browser(school, account, expectedSession) }
    val browserState by browser.state.collectAsState()
    ReportInitialPageReady(browserState.courses.isNotEmpty() || browserState.error.isNotBlank() ||
        (browserState.context != null && !browserState.loading))
    val courses = browserState.courses
    val loading = browserState.loading
    val error = browserState.error
    val categories = browserState.context?.scopes.orEmpty()
    var query by rememberSaveable(account) { mutableStateOf("") }
    var searchVisible by rememberSaveable(account) { mutableStateOf(false) }
    var revision by remember(account) { mutableIntStateOf(0) }
    var selectedRevision by remember(account) { mutableIntStateOf(0) }
    var pendingSelection by remember(account) { mutableStateOf<Course?>(null) }
    var multiSelect by remember(account, selectedCategory) { mutableStateOf(false) }
    var checkedIds by remember(account, selectedCategory) { mutableStateOf(emptySet<String>()) }
    var batchConfirmation by remember(account) { mutableStateOf<List<Course>?>(null) }
    var selecting by remember(account) { mutableStateOf(false) }
    var batchJob by remember(account) { mutableStateOf<Job?>(null) }
    val websiteFilters = remember { com.tyust.course.academic.plugin.AcademicProviderRegistry.hasCapability(school, "selection.filters") }
    val definitions = browserState.filters
    val filtersError = browserState.filterError
    var appliedWebsiteFilters by rememberPageData<CourseFilterValues?>("academic.courses.$cacheKey.filters") { null }
    var draftWebsiteValues by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var serverQuery by rememberPageData("academic.courses.$cacheKey.keyword") { "" }
    LaunchedEffect(query) { kotlinx.coroutines.delay(300); serverQuery = query }
    var filter by rememberPageData("academic.courses.$cacheKey.filter") { AcademicCourseFilter() }
    var draftFilter by remember(account) { mutableStateOf(filter) }
    var showFilters by remember(account) { mutableStateOf(false) }
    val visibleCourses = remember(courses, query, filter, websiteFilters) { if (websiteFilters) courses else courses.filter {
        (query.isBlank() || listOf(it.name, it.teacher, it.courseId, it.jxbmc).any { value -> value.contains(query, true) }) && filter.matches(it)
    } }

    LaunchedEffect(selectedCategory, revision, appliedWebsiteFilters, serverQuery) {
        browser.open(CourseQuery(scopeId = selectedCategory, keyword = serverQuery, filters = appliedWebsiteFilters), refresh = revision > 0)
    }
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    var foreground by remember { mutableStateOf(lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) }
    DisposableEffect(browser, lifecycle) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, _ ->
            foreground = lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); browser.setActive(false) }
    }
    SideEffect { browser.setActive(foreground && isActive && tab == 0); browser.setBusy(selecting) }
    LaunchedEffect(courses) { checkedIds = checkedIds.intersect(courses.map { it.catalogSelectionKey() }.toSet()) }

    fun select(course: Course) {
        if (selecting) return
        selecting = true
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { AcademicCourseBridge.select(school, account, course, expectedSession) }
                if (!sessions.isCurrent(expectedSession)) return@launch
                GlassToaster.show(result.message.ifBlank { result.status.displayName() })
                if (result.status in setOf(AcademicStatus.SUCCESS, AcademicStatus.ALREADY_SELECTED)) { revision++; selectedRevision++ }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { if (sessions.isCurrent(expectedSession)) GlassToaster.show(e.message ?: "选课失败") }
            finally { if (sessions.isCurrent(expectedSession)) selecting = false }
        }
    }

    Scaffold(containerColor = Color.Transparent, topBar = {
        Column(Modifier.fillMaxWidth().moduleEntrance(0).reportNoticeAnchor()) {
            Row(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 16.dp).height(64.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                SystemSegmentedControl(options = listOf("可选", "已选"), selectedIndex = tab,
                    onSelect = { tab = it }, modifier = Modifier.weight(1f), height = 48.dp)
                LiquidActionGroup(spacing = 4.dp) {
                    action(index = 0, icon = Icons.Default.Search, contentDescription = "搜索课程",
                        onClick = { searchVisible = !searchVisible }, presence = if (tab == 0) 1f else 0f)
                    action(index = 1, icon = Icons.Default.Refresh, contentDescription = "刷新课程",
                        onClick = { if (tab == 0) revision++ else selectedRevision++ })
                    action(index = 2, icon = Icons.Default.FilterList, contentDescription = "筛选课程",
                        enabled = !websiteFilters || !loading && categories.isNotEmpty(),
                        onClick = {
                            if (websiteFilters) {
                                when {
                                    loading -> GlassToaster.show("正在读取选课状态")
                                    categories.isEmpty() -> GlassToaster.show("选课未开放，暂无法获取筛选条件")
                                    selectedCategory.isBlank() -> GlassToaster.show("请先选择一个轮次，再使用学校筛选")
                                    else -> { draftWebsiteValues = appliedWebsiteFilters?.values.orEmpty(); showFilters = true }
                                }
                            } else { draftFilter = filter; showFilters = true }
                        }, presence = if (tab == 0) 1f else 0f)
                }
            }
            if (tab == 0) {
                Text(
                    text = "${school.name} · ${AcademicCapabilities.name(school.academicSystem)}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
                    maxLines = 2,
                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis
                )
                AnimatedVisibility(searchVisible, enter = ModuleMotion.expand(rememberGlassAccessibilityMode().reduceMotion),
                    exit = ModuleMotion.collapse(rememberGlassAccessibilityMode().reduceMotion)) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        GlassTextField(value = query, onValueChange = { query = it }, placeholder = "搜索课程、教师或课程号",
                            leadingIcon = Icons.Default.Search, modifier = Modifier.weight(1f))
                        SystemIconButton(onClick = { query = ""; searchVisible = false }, icon = Icons.Default.Close, contentDescription = "关闭搜索")
                    }
                }
                if (categories.isNotEmpty()) SystemPicker(
                    options = listOf(if (school.academicSystem == AcademicSystem.ZF_OLD.id) "全部课程类别" else "全部轮次与分类") + categories.map { it.name },
                    selectedIndex = (categories.indexOfFirst { it.id == selectedCategory } + 1).coerceAtLeast(0),
                    onSelect = { index ->
                        selectedCategory = if (index == 0) "" else categories[index - 1].id
                        appliedWebsiteFilters = null; draftWebsiteValues = emptyMap(); showFilters = false
                    },
                    label = if (school.academicSystem == AcademicSystem.ZF_OLD.id) "类别" else "轮次",
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    maxLabelLines = if (school.academicSystem == AcademicSystem.ZF_OLD.id) 1 else 2
                )
            }
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(top = padding.calculateTopPadding()).moduleEntrance(1)) {
            if (tab == 1) {
                AcademicSelectedCoursesRoute(school, selectedRevision)
            } else {
                if (multiSelect) Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("已选 ${checkedIds.size}", style = MaterialTheme.typography.labelMedium, modifier = Modifier.weight(1f))
                    TextButton(onClick = { checkedIds = visibleCourses.filterNot { it.isSelected }.map { it.catalogSelectionKey() }.toSet() }, enabled = !selecting) { Text("全选") }
                    TextButton(onClick = { courses.filter { it.catalogSelectionKey() in checkedIds }.forEach(::add); multiSelect = false; checkedIds = emptySet() }, enabled = checkedIds.isNotEmpty() && !selecting) { Text("入队") }
                    TextButton(onClick = { batchConfirmation = courses.filter { it.catalogSelectionKey() in checkedIds } }, enabled = checkedIds.isNotEmpty() && !selecting) { Text("选课") }
                    SystemIconButton(onClick = { batchJob?.cancel(); multiSelect = false; checkedIds = emptySet() }, icon = Icons.Default.Close, contentDescription = if (selecting) "停止后续选课" else "退出多选")
                }
                val activeCategories = categories.filter { selectedCategory.isBlank() || it.id == selectedCategory }
                if (activeCategories.isNotEmpty() && activeCategories.all { it.params["selectionAllowed"] == "false" }) {
                    Text("当前为退选阶段，可查看课程和办理退课", style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp))
                }
                if (error.isNotBlank() && courses.isEmpty()) {
                    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                        SystemEmptyState(title = "课程加载失败", message = error) {
                            SystemSecondaryButton(text = "重新加载", onClick = { appliedWebsiteFilters = null; revision++ })
                        }
                    }
                } else if (!loading && categories.isEmpty()) {
                    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                        SystemEmptyState(title = "选课未开放", message = "选课未开放，暂无法获取筛选条件。学校开放后请刷新；课表和成绩仍可查询。") {
                            SystemSecondaryButton(text = "刷新轮次", onClick = { revision++ })
                        }
                    }
                } else key(account, selectedCategory, serverQuery, appliedWebsiteFilters) {
                    if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 20.dp))

                    CourseListScreen(
                        courses = visibleCourses,
                        isLoading = loading, onRefresh = { revision++ }, onSearch = { query = it },
                        onCourseSelect = { if (!selecting) pendingSelection = it }, isDetailsReady = !loading,
                        isMultiSelectMode = multiSelect, selectedClassIds = checkedIds, isBatchSelecting = selecting,
                        onToggleSelection = { id, selected -> checkedIds = if (selected) checkedIds - id else checkedIds + id },
                        onEnterMultiSelect = { id -> if (!selecting) { multiSelect = true; checkedIds = setOf(id) } },
                        browserState = browserState,
                        onVisibleGroups = browser::visible,
                        onToggleGroup = browser::toggle,
                        onExpandAll = browser::expandAll,
                        onCollapseAll = browser::collapseAll,
                        onStopPreload = browser::stopBulk,
                        onRetryPreload = browser::retryFailed,
                        onLoadMore = browser::loadMore,
                        localFilterNotice = !websiteFilters && filter.active
                    )
                }
            }
        }
    }
    batchConfirmation?.let { selected ->
        SystemConfirmDialog(title = "确认批量选课", text = "按顺序提交已勾选的 ${selected.size} 个教学班。验证码、登录失效或结果待确认时，将停止后续提交。",
            confirmText = "确认提交", onDismiss = { batchConfirmation = null }, onConfirm = {
                batchConfirmation = null
                if (!selecting && sessions.isCurrent(expectedSession)) {
                    selecting = true
                    batchJob = scope.launch {
                        try {
                            val result = withContext(Dispatchers.IO) { runAcademicBatch(selected) { AcademicCourseBridge.select(school, account, it, expectedSession) } }
                            if (!sessions.isCurrent(expectedSession)) return@launch
                            GlassToaster.show("已提交 ${result.attempted} 个，成功 ${result.succeeded} 个" + if (result.stopped) "；${result.message}" else "")
                        } catch (e: CancellationException) { throw e }
                        catch (e: Exception) { if (sessions.isCurrent(expectedSession)) GlassToaster.show(e.message ?: "批量选课已停止") }
                        finally {
                            if (sessions.isCurrent(expectedSession)) {
                                selecting = false; multiSelect = false; checkedIds = emptySet(); revision++; selectedRevision++
                            }
                        }
                    }
                }
            })
    }
    if (showFilters && websiteFilters) com.tyust.course.ui.screen.AcademicWebsiteFiltersDialog(
        definitions = definitions, error = filtersError, loading = loading, values = draftWebsiteValues,
        onValuesChange = { draftWebsiteValues = it }, onDismiss = { showFilters = false },
        onRetry = { appliedWebsiteFilters = null; draftWebsiteValues = emptyMap(); revision++ },
        onApply = { definitions?.let { appliedWebsiteFilters = CourseFilterValues(it.revision, draftWebsiteValues); revision++ }; showFilters = false },
        onClear = { draftWebsiteValues = emptyMap(); appliedWebsiteFilters = null; showFilters = false; revision++ })
    if (showFilters && !websiteFilters) SystemDialog(onDismissRequest = { showFilters = false }, title = { Text("课程筛选") },
        confirmButton = { SystemPrimaryButton(text = "应用", enabled = draftFilter.credit.isBlank() || draftFilter.credit.toDoubleOrNull()?.let { it.isFinite() && it >= 0 } == true,
            onClick = { filter = draftFilter; showFilters = false }) },
        dismissButton = { SystemSecondaryButton(text = "清除", onClick = { filter = AcademicCourseFilter(); draftFilter = filter; showFilters = false }) }) {
        Column(Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            com.tyust.course.ui.screen.SchoolFormField("教师", draftFilter.teacher, { draftFilter = draftFilter.copy(teacher = it) })
            com.tyust.course.ui.screen.SchoolFormField("上课时间", draftFilter.time, { draftFilter = draftFilter.copy(time = it) })
            com.tyust.course.ui.screen.SchoolFormField("上课地点", draftFilter.location, { draftFilter = draftFilter.copy(location = it) })
            com.tyust.course.ui.screen.SchoolFormField("学分", draftFilter.credit, { draftFilter = draftFilter.copy(credit = it) })
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(draftFilter.availableOnly, { draftFilter = draftFilter.copy(availableOnly = it) })
                Text("仅显示学校已公布的有余量教学班", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
            }
            Text("按已加载的学校数据筛选；学校未公布的容量不会当作有余量。", style = MaterialTheme.typography.bodySmall)
        }
    }
    pendingSelection?.let { course ->
        val allowed = course.completeParams["selectionAllowed"] != "false"
        SystemConfirmDialog(title = if (allowed) "确认选课" else "当前不可选课",
            text = if (allowed) listOf(course.name, course.teacher, course.time).filter(String::isNotBlank).joinToString("\n") else "该轮次处于退选阶段。",
            onDismiss = { pendingSelection = null }, confirmText = if (allowed) "选课" else "知道了", showCancel = allowed,
            onConfirm = { pendingSelection = null; if (allowed) select(course) })
    }
}

@Composable
fun AcademicSelectedCoursesRoute(school: SchoolConfig, refreshRevision: Int = 0, onLoadingChange: (Boolean) -> Unit = {}) {
    if (!com.tyust.course.academic.plugin.AcademicProviderRegistry.hasCapability(school, "selection.enrolled")) {
        AcademicCapabilityUnavailable("已选课程", "该学校尚未适配已选课程查询"); return
    }
    val scope = rememberCoroutineScope()
    val account = UserManager.getInstance().currentAccountStorageKey
    val sessions = UserManager.getInstance().sessionState
    val session by sessions.state.collectAsState()
    val expectedSession = session.token
    var courses by rememberPageData<List<Course>>("academic.selected") { emptyList() }
    var loadedRevision by rememberPageData("academic.selected.loadedRevision") { -1 }
    var loading by remember(account) { mutableStateOf(true) }
    var error by remember(account) { mutableStateOf("") }
    var dropping by remember(account) { mutableStateOf(false) }
    var revision by remember(account) { mutableIntStateOf(0) }
    var pendingDrop by remember(account) { mutableStateOf<Course?>(null) }
    val currentLoadingChange by rememberUpdatedState(onLoadingChange)
    LaunchedEffect(loading) { currentLoadingChange(loading) }
    LaunchedEffect(expectedSession) { error = ""; pendingDrop = null; dropping = false }
    LaunchedEffect(account, revision, refreshRevision, expectedSession) {
        if (revision == 0 && loadedRevision == refreshRevision) { loading = false; return@LaunchedEffect }
        loading = true; error = ""
        try {
            val loaded = withContext(Dispatchers.IO) { AcademicCourseBridge.selectedCourses(school, account, expectedSession) }
            if (sessions.isCurrent(expectedSession)) { courses = loaded; loadedRevision = refreshRevision }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { if (sessions.isCurrent(expectedSession)) error = e.message ?: "已选课程加载失败" }
        finally { if (sessions.isCurrent(expectedSession) && kotlinx.coroutines.currentCoroutineContext()[Job]?.isActive == true) loading = false }
    }
    if (error.isNotBlank()) Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        SystemEmptyState(title = "已选课程加载失败", message = error) { SystemSecondaryButton(text = "重试", onClick = { revision++ }) }
    } else SelectedCoursesScreen(courses, loading, dropping, onRefresh = { revision++ }, onDropCourse = { pendingDrop = it })
    pendingDrop?.let { course ->
        SystemConfirmDialog(title = "确认退课", text = course.name, confirmText = "退课", onDismiss = { pendingDrop = null }, onConfirm = {
            pendingDrop = null; dropping = true
            scope.launch {
                try {
                    val result = withContext(Dispatchers.IO) { AcademicCourseBridge.drop(school, account, course, expectedSession) }
                    if (sessions.isCurrent(expectedSession)) {
                        GlassToaster.show(result.message.ifBlank { result.status.displayName() }); revision++
                    }
                } catch (e: CancellationException) { throw e }
                catch (e: Exception) { if (sessions.isCurrent(expectedSession)) GlassToaster.show(e.message ?: "退课失败") }
                finally { if (sessions.isCurrent(expectedSession)) dropping = false }
            }
        })
    }
}

private fun AcademicStatus.displayName(): String = when (this) {
    AcademicStatus.SUCCESS -> "操作成功"
    AcademicStatus.ALREADY_SELECTED -> "课程已选"
    AcademicStatus.NO_CAPACITY -> "暂无余量"
    AcademicStatus.RESULT_UNKNOWN -> "结果待确认，请检查已选课程"
    AcademicStatus.CAPTCHA_REQUIRED -> "需要输入验证码，请重新登录后继续"
    AcademicStatus.HUMAN_VERIFICATION_REQUIRED -> "需要完成学校的人机验证或二次确认"
    AcademicStatus.SESSION_EXPIRED -> "登录已失效，请重新登录"
    AcademicStatus.ROUND_CLOSED -> "当前选课轮次未开放"
    AcademicStatus.CONFLICT -> "课程冲突"
    AcademicStatus.CREDIT_LIMIT -> "超出学分限制"
    AcademicStatus.PAGE_CHANGED -> "学校页面已变化，请重新加载"
    AcademicStatus.UNSUPPORTED -> "此项操作请在学校网页完成"
    AcademicStatus.INVALID_CREDENTIALS -> "账号或密码不正确"
    AcademicStatus.NETWORK_RETRYABLE -> "网络暂不可用，请稍后重试"
    AcademicStatus.UNTRUSTED_URL -> "学校页面跳转到了未配置的域名"
    AcademicStatus.VALIDATION_FAILED -> "学校未接受此次操作"
}
