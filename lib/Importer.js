import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import prompts from 'prompts';
import Utils from './Utils.cjs';
import ZipEditor from './ZipEditor.js';

let LIMIT;
let IS_DEBUG;
export default class Importer {
  constructor(options) {
    IS_DEBUG = options.IS_DEBUG;
    LIMIT = options.LIMIT;
    // whether new users are emailed an invite to set their password
    this.inviteUsers = Boolean(options.INVITE_USERS);
    this.exportData = {};
    this.importData = {
      sourcePath: options.sourcePath,
      exportPath: undefined,
      apiUrl: undefined,
      authToken: undefined,
      maps: {
        // legacy role name -> preferred v1 role shortName(s), in order; the first that exists in the
        // target is used to pre-select the mapping. later entries are the current v1 role names
        roleNames: {
          "Authenticated User": ["authuser", "reviewer"],
          "Course Creator": ["contentcreator", "author"],
          "Product Manager": ["contentcreator", "author"],
          "Super Admin": ["admin", "superuser", "siteadmin"],
          "Tenant Admin": ["admin", "superuser", "siteadmin"]
        },
        roleIds: {},
        userIds: {},
        presetIds: {},
        courseIds: {}
      }
    };
    this.status = { success: [], error: [], skip: [], warn: [] };
    // plugins removed from every course before import, by folder type, each with the reason it's retired
    this.pluginBlacklist = JSON.parse(fs.readFileSync(new URL('./retiredPlugins.json', import.meta.url), 'utf8'));
    delete this.pluginBlacklist._comment;
    // old email domain -> the one its users have moved to
    this.emailDomains = JSON.parse(fs.readFileSync(new URL('./emailDomains.json', import.meta.url), 'utf8'));
    delete this.emailDomains._comment;
  }
  async init() {
    this.hacks = await loadHacks();
    if(this.hacks.length) console.log(`Loaded migration hacks for: ${this.hacks.map(h => h.plugin).join(', ')}`);
    debug('init', this.importData.sourcePath);    
    let migratePath = this.importData.sourcePath;
    try {
      const nestedPath = path.join(migratePath, 'at-migrate'); // look for a nested at-migrate folder in case specified an AAT src
      if(fs.statSync(nestedPath, { throwIfNoEntry: false })) migratePath = nestedPath
    } catch {}
    debug('migratePath', migratePath);
    debug('readdirSync', fs.readdirSync(migratePath));
    const { exportId } = await prompts({
      type: 'select',
      name: 'exportId',
      message: `Choose an export to restore`,
      choices: fs.readdirSync(migratePath).map(f => Object.create({ title: f, value: f }))
    });
    this.importData.exportId = exportId
    this.importData.exportPath = path.join(migratePath, exportId)
    
    this.exportData = await Utils.loadJson(path.join(this.importData.exportPath, 'export.json'));

    // no import.json on a first run, so a failure here just means there's nothing to resume from
    try {
      this.importData = Object.assign(this.importData, await Utils.loadJson(path.join(this.importData.exportPath, 'import.json')));
    } catch(e) {
      debug('no existing import.json', e.message);
    }

    if(!this.importData.apiUrl) {
      const { apiUrl } = await prompts({
        type: 'text',
        name: 'apiUrl',
        message: `URL to the API`
      });
      this.importData.apiUrl = apiUrl;
    }
    if(!this.importData.apiUrl) {
      throw new Error('An API URL is required to import the data');
    }
    await this.checkAuth();
    await this.checkAssignableRoles();

    // what this tool has imported is recorded in import.json by legacy id, which is the only reliable
    // record: an imported course handed back to an owner who hasn't shared it is invisible to the
    // importing token, so it can't be found on the target to be skipped
    this.importData.maps.courseIds ??= {};
    const recorded = this.importData.maps.courseIds;
    try {
      const courses = (await Utils.requestAll('content/query', {
        ...this.importData,
        method: 'POST',
        body: JSON.stringify({ _type: 'course' }),
        headers: { 'Content-Type': 'application/json' }
      })).data;
      console.log(`Found ${courses.length} existing courses in the DB`);
      // courses imported before ids were recorded can only be recognised by title; a course already
      // recorded against another legacy course doesn't count, so two sharing a title both import
      const recordedTargets = new Set(Object.values(recorded).map(String));
      const existingTitles = new Set(courses.filter(c => !recordedTargets.has(c._id.toString())).map(c => c.title.toString()));
      this.unImportedCourseIds = new Set(this.exportData.courses
        .filter(c => !recorded[c._id] && !existingTitles.has(c.title.toString()))
        .map(c => c._id));
      debug('Un-imported courses:', Array.from(this.unImportedCourseIds));

      const total = this.exportData.courses.length
      const completed = total - this.unImportedCourseIds.size;
      // Continue comes first even with nothing left to import, so the default is never Restart, which
      // imports every course again: with nothing left it just runs the verification
      const choices = [{ title: 'Continue', value: 'Continue' }, { title: 'Restart', value: 'Restart' }, { title: 'Exit', value: 'Exit' }];

      const { action } = await prompts({
        type: 'select',
        name: 'action',
        message: `Existing import data found (${completed}/${total} courses imported), how do you want to proceed?`,
        choices
      });
      if(action === 'Restart') {
        console.log('Existing import data will be cleared');
        this.status = { success: [], error: [], skip: [], warn: [] };
        this.importData.maps.courseIds = {};
        this.unImportedCourseIds = new Set(this.exportData.courses.map(c => c._id));
      }
      if(action === 'Exit') {
        console.log('Import cancelled');
        process.exit();
      }
    } catch(e) {
      // couldn't work out what's on the target, so attempt every course not recorded as imported
      log('fail', 0, `Couldn't check for existing courses, all courses not recorded as imported will be attempted: ${e.message}`);
      debug(e.stack);
    }
    if(!this.unImportedCourseIds) {
      this.unImportedCourseIds = new Set(this.exportData.courses.filter(c => !recorded[c._id]).map(c => c._id));
    }

    await this.saveMetadata();
  }
  async run() {
    try {
      await this.importUsers();
      await this.saveMetadata();
      try {
        await this.importThemePresets();
      } catch(e) {
        this.warn(null, `Theme preset import failed, courses will still be imported: ${e.message}`);
      }
      await this.saveMetadata();
      await this.importCourses();
      await this.saveMetadata();
      return this.status;
    } catch(e) {
      log('error', 0, e);
      process.exit();
    }
  }

  async checkAuth() {
    try {
      if(!this.importData.authToken) {
        throw new Error('AUTH_TOKEN_MISSING: Authentication token missing');
      }
      const res = await Utils.request('auth/check', this.importData);
      if(res.status === 200) log('success', 0, `Successfully authenticated as ${res.data.user.email} [${res.data.scopes}]`);
    } catch(e) {
      log('fail', 0, `Auth check failed, ${e}`)
      if(!e.message.includes('AUTH_TOKEN_MISSING') && !e.message.includes('AUTH_TOKEN_EXPIRED')) {
        return process.exit()
      }
      const { authToken } = await prompts({
        type: 'text',
        name: 'authToken',
        message: `An auth token is required to import the data, please enter it now`
      });
      this.importData.authToken = authToken;
      await this.saveMetadata();
    }
  }

  /**
   * Works out which roles the token can give new users, and stops before anything is written if the import
   * would need one it can't. v1 only lets a user assign the roles its own role manages, and a super user's
   * token can't carry the super scope, so its role manages nothing: without this, the import only finds out
   * at the first user it registers
   */
  async checkAssignableRoles() {
    if(!this.exportData.users.length) return;
    const { data: auth } = await Utils.request('auth/check', this.importData);
    const { data: roles } = await Utils.requestAll('roles', this.importData);
    const tokenRoles = roles.filter(r => r._id.toString() === auth.user?.role?.toString());
    // v1 serves the roles the caller can assign from the same resolution its guards use, so prefer
    // that; a server too old to send it is worked out from the token's role and what it manages
    const assignable = new Set(auth.assignableRoles ?? tokenRoles.flatMap(r => r.manages ?? []));
    // a system role is assigned by v1 itself and can't be given to anyone, not even by a super user
    this.assignableRoles = roles.filter(r => !r.isSystem && assignable.has(r.shortName));

    const tokenRoleNames = tokenRoles.map(r => r.displayName).join(', ') || 'none';
    if(!this.assignableRoles.length) {
      throw new Error(`This token's role (${tokenRoleNames}) can't assign any roles, so no users can be imported. Use a token from an account whose role manages every role you'll map users to`);
    }
    // a resumed import already has its mapping, which may have been made with a different token
    const assignableIds = new Set(this.assignableRoles.map(r => r._id.toString()));
    const unassignable = [...new Set(Object.values(this.importData.maps.roleIds))].filter(id => !assignableIds.has(id));
    if(unassignable.length) {
      const names = unassignable.map(id => roles.find(r => r._id.toString() === id)?.displayName ?? id).join(', ');
      throw new Error(`This token's role (${tokenRoleNames}) can't assign ${names}, which users are mapped to in import.json. Use a token from an account whose role manages it, or remove maps.roleIds from import.json to map roles again`);
    }
    log('success', 0, `Token can assign: ${this.assignableRoles.map(r => r.displayName).join(', ')}`);
  }

  async importUsers() {
    if(!this.exportData.users.length) {
      return console.log('No users to import');
    }
    const { data: existingUsers } = await Utils.requestAll('users', this.importData);
    const assignableRoles = this.assignableRoles;

    if(!Object.keys(this.importData.maps.roleIds).length) {
      const rolesChoices = assignableRoles.map(r => {
        return { title: r.displayName, value: r._id };
      });
      console.log('You will now be prompted to map the old roles to the new ones.');
  
      const promptData = await prompts(this.exportData.roles.map(r => {
        // pre-select the first preferred role (by shortName) that exists in the target, else the first choice
        const preferred = (this.importData.maps.roleNames[r.name] || []).find(shortName => assignableRoles.some(nr => nr.shortName === shortName));
        const initial = Math.max(0, assignableRoles.findIndex(nr => nr.shortName === preferred));
        return {
          type: 'select',
          name: r.name,
          message: `Choose a new role for all '${r.name}' users`,
          choices: rolesChoices,
          initial
        }
      }));
      Object.entries(promptData).forEach(([oldName, newId]) => {
        this.importData.maps.roleIds[this.exportData.roles.find(r => r.name === oldName)._id] = newId.toString();
      });
    }
    // import users
    console.log(`Attempting to import ${this.exportData.users.length} users`);
    
    // legacy installs before 0.11 didn't lower-case emails, so one person can have several records;
    // v1 emails are unique, so each group becomes one user with every legacy id mapped to it
    // keyed by the address a user is imported at, so someone with records at both an old domain and
    // the one it moved to becomes one user too
    const usersByEmail = new Map();
    // legacy logins needn't be email addresses (e.g. 'admin'), but a v1 user signs in and is invited by
    // email, so one without an address could never be used; courses it owned import unowned
    const loginOnly = this.exportData.users.filter(u => !isEmail(u.email));
    if(loginOnly.length) this.warn(null, `Skipped ${loginOnly.length} user(s) whose login isn't an email address, so can't sign in to v1: ${loginOnly.map(u => u.email).join(', ')}`);
    for(const u of this.exportData.users.filter(u => isEmail(u.email))) {
      const key = this.migrateEmail(u.email).toLowerCase();
      usersByEmail.set(key, [...(usersByEmail.get(key) ?? []), u]);
    }
    const moved = this.exportData.users.filter(u => isEmail(u.email) && this.migrateEmail(u.email) !== u.email).length;
    if(moved) this.warn(null, `${moved} user email address(es) moved to their new domain (${Object.entries(this.emailDomains).map(([from, to]) => `${from} → ${to}`).join(', ')})`);
    for(const [email, group] of usersByEmail) {
      if(group.length > 1) this.warn(null, `${group.length} legacy users share the email ${email}, merging them into one user`);
    }
    const total = usersByEmail.size;
    await Promise.all([...usersByEmail.entries()].map(async ([email, group], i) => {
      const [userData] = group;
      const progressStr = `${(i+1).toString().padStart(total.toString().length, '0')}/${total}`;
      // at the new address if they're there, else at an old one (say, imported before their domain moved)
      const findUser = address => existingUsers.find(u => u.email.toLowerCase() === address.toLowerCase());
      const existingUser = findUser(email) ?? group.map(u => findUser(u.email)).find(Boolean);
      if(existingUser) {
        log('skip', 1, `${progressStr} User '${existingUser.email}' already exists, skipping`);
        group.forEach(u => { this.importData.maps.userIds[u._id] = existingUser._id; });
        return;
      }
      const { data: { _id } } = await Utils.request('auth/local/register', {
        ...this.importData,
        method: 'POST',
        body: JSON.stringify({
          email,
          // with no password, v1 generates an unusable one and emails an invite to set their own; with
          // one, no email goes out, and the user can only get in by resetting their password
          ...(!this.inviteUsers && { password: crypto.randomBytes(16).toString('hex') }),
          firstName: userData.firstName,
          lastName: userData.lastName,
          // a v1 user holds a single role; left unset, it defaults to the most basic one
          role: this.getRoleId(group)
        }),
        headers: { 'Content-Type': 'application/json' }
      });
      log('success', 1, `${progressStr} Imported ${email}${this.inviteUsers ? ', invite sent' : ''}`);
      group.forEach(u => { this.importData.maps.userIds[u._id] = _id; });
    }));
    console.log('');
  }

  /**
   * The address a legacy user is imported at: on the new domain if theirs has moved (see emailDomains.json)
   * @param {String} email
   * @return {String}
   */
  migrateEmail(email) {
    const at = email.lastIndexOf('@');
    if(at === -1) return email;
    const to = this.emailDomains[email.slice(at + 1).toLowerCase()];
    return to ? `${email.slice(0, at)}@${to}` : email;
  }

  /**
   * Picks the one role a v1 user can hold from every role its legacy records had, preferring the most senior
   * @param {Array<Object>} group Legacy users sharing an email
   * @return {String|undefined} The mapped v1 role id
   */
  getRoleId(group) {
    const names = [...new Set(group.flatMap(u => u.roleNames ?? []))]
      .sort((a, b) => rolePriority(a) - rolePriority(b));
    for(const name of names) {
      // an export can name a role that no longer exists in it, or one left unmapped by the prompt
      const oldRole = this.exportData.roles.find(r => r.name === name);
      const newId = oldRole && this.importData.maps.roleIds[oldRole._id];
      if(newId) return newId;
      this.warn(null, `Could not map role '${name}' for ${group[0].email}, skipping it`);
    }
  }

  async importThemePresets() {
    const presets = this.exportData.themePresets || [];
    // map of old preset id -> properties, used to apply theme variables to courses (see importCourse)
    this.presetPropsById = new Map(presets.map(p => [p._id, p.properties || {}]));
    if(!presets.length) {
      return console.log('No theme presets to import');
    }
    // theme presets are now rows in the shared presets collection, keyed by title and theme
    // queried by type: a plain preset listing is shaped as a generic preset, which has no parentTheme,
    // so nothing would match and every preset would be created again (refused as a duplicate name)
    const { data: existing } = await Utils.requestAll('presets/query', {
      ...this.importData,
      method: 'POST',
      body: JSON.stringify({ _type: 'themepreset' }),
      headers: { 'Content-Type': 'application/json' }
    });
    const { data: plugins } = await Utils.requestAll('contentplugins', this.importData);
    const themes = plugins.filter(p => p.type === 'theme');
    // v1 refuses a second preset whose name differs only in case, so match names the same way
    const key = (title, parentTheme) => `${title.trim().toLowerCase()}::${parentTheme}`;
    const existingByKey = new Map(existing.filter(p => p._type === 'themepreset').map(p => [key(p.title, p.parentTheme), p._id]));
    console.log(`Attempting to import ${presets.length} theme presets`);

    for(const preset of presets) {
      const title = decodeEntities(preset.displayName ?? '').slice(0, 60);
      const parentTheme = this.getThemeName(preset.parentTheme, themes);
      if(!parentTheme) {
        this.warn(null, `Theme preset '${title}' is for a theme that isn't installed (${preset.parentTheme}), skipping`);
        continue;
      }
      const existingId = existingByKey.get(key(title, parentTheme));
      if(existingId) {
        this.importData.maps.presetIds[preset._id] = existingId;
        log('skip', 1, `Theme preset '${title}' already exists, skipping`);
        continue;
      }
      try {
        const { data } = await Utils.request('presets', {
          ...this.importData,
          method: 'POST',
          // legacy presets were visible to everyone, where a v1 preset starts private to its creator;
          // sharing one with everyone needs the write:sitepresets scope
          body: JSON.stringify({ _type: 'themepreset', title, parentTheme, properties: preset.properties || {}, _access: { public: true } }),
          headers: { 'Content-Type': 'application/json' }
        });
        this.importData.maps.presetIds[preset._id] = data._id;
        existingByKey.set(key(title, parentTheme), data._id);
        log('success', 1, `Imported theme preset '${title}'`);
      } catch(e) {
        this.warn(null, `Theme preset '${title}' could not be imported, ${e.message}`);
      }
    }
    console.log('');
  }

  // legacy presets name the theme by its short key (e.g. 'vanilla'), v1 by its plugin name
  getThemeName(parentTheme, themes) {
    const theme = themes.find(t => t.name === parentTheme) ??
      themes.find(t => t.targetAttribute === `_${parentTheme}` || t.theme === parentTheme);
    return theme?.name;
  }

  async importCourses() {
    const toImportTotal = this.unImportedCourseIds.size;
    if(!toImportTotal) {
      return console.log('No courses to import');
    }
    console.log(`Attempting to import ${toImportTotal} courses`);
    
    let done = 0;
    for (const course of this.exportData.courses) {
      if(LIMIT !== undefined && done === LIMIT) break;
      const progressStr = `${(done+1).toString().padStart(toImportTotal.toString().length, '0')}/${toImportTotal}`;
      try {
        if(!this.unImportedCourseIds.has(course._id)) {
          this.status.skip.push(course._id);
          log('skip', 1, `${progressStr} Course '${course.title}' (${course._id}) found, skipping`);
          continue;
        }
        console.log(`  - ${progressStr} Importing ${course._id} ${course.title}`);

        await this.importCourse(course);
        this.status.success.push(course._id);
        log('success', 2, 'Import successful');
      } catch(e) {
        log('fail', 2, `Import failed, ${e.message}`);
        debug(e.stack);
        e.courseId = course._id;
        this.status.error.push(e);
      }
      await this.saveMetadata();
      done++;
    }
    Object.entries(this.status).forEach(([key, value]) => {
      this.status[key] = [...new Set([...value, ...this.status[key]])];
    });
    console.log('');
  }

  /**
   * Records a non-fatal problem and logs it. Warnings are for data we couldn't migrate faithfully
   * but which didn't stop the import (dropped shares, unrestored owners): the inline log alone is
   * easy to miss in a long run, so they're also collected into the summary and saved to import.json.
   */
  warn(course, message) {
    this.status.warn.push({ courseId: course?._id, courseTitle: course?.title, message });
    log('warn', course ? 2 : 0, message);
  }

  async importCourse(course) {
    const zipPath = path.resolve(this.importData.exportPath, `${course._id}.zip`);
    if(!fs.statSync(zipPath, { throwIfNoEntry: false })) {
      throw new Error(`No zip found for course ${course._id} at ${zipPath}`);
    }
    // the course is uploaded, so the target needn't share a disk with this machine; edits go into
    // a copy of the zip rather than an unpacked tree, so its media is never decompressed
    const zip = await ZipEditor.copy(zipPath, path.join(os.tmpdir(), `at-migrate-${course._id}-${Date.now()}.zip`));
    try {
      const entries = await zip.list();
      const langDir = getLangDir(entries);
      const courseEntry = `${langDir}/course.json`;
      const courseJson = await zip.readJson(courseEntry);

      // add course attributes not included in export
      if(course.heroImage) {
        const filename = path.basename(course.heroImage);
        await zip.writeFile(`${langDir}/assets/${filename}`, path.join(this.importData.exportPath, course.heroImage));
        await this.addToAssetsJson(zip, entries, `${langDir}/assets.json`, filename);
        // the value written to course.json must be a forward-slash, src-relative Adapt asset path
        courseJson.heroImage = `course/en/assets/${filename}`;
      }
      // fall back to the course's theme preset by setting its variables directly on the course, so they
      // persist on insert (equivalent to the coursetheme apply route, which only sets themeVariables).
      // a course's own variables win: applying a preset copies it onto the course, so they hold any
      // changes made since. requires the preset's parentTheme to be installed in the target, else the
      // import will strip them.
      const themeVariables = !hasValues(courseJson.themeVariables) && course.themePreset && this.presetPropsById?.get(course.themePreset);
      if(themeVariables) {
        debug('theme preset:', course.themePreset, themeVariables);
        courseJson.themeVariables = themeVariables;
      }
      courseJson._access = this.getCourseAccess(course);
      // the export carries tags as titles in the manifest only (a legacy build writes none into the
      // course), and the v1 import creates or matches tags by title from course.json. Needs a target
      // with cgkineo/adapt-authoring#1349: before it, importing a course that carries tags throws
      if(course.tags?.length) courseJson.tags = course.tags;
      await zip.writeJson(courseEntry, courseJson);
      await this.removeBlacklistedPlugins(zip, entries, path.posix.dirname(langDir), course);
      await this.applyHacks(zip, entries, path.posix.dirname(langDir), course);

      const data = await this.uploadCourse(zip.path);
      // the record a resumed import skips by, so it's kept even without an id to find the course by
      this.importData.maps.courseIds[course._id] = data?.courseId?.toString() ?? true;
      this.reportQuarantine(course, data);
      await this.restoreCourseOwner(course, data?.courseId);
    } finally {
      await zip.cleanUp();
    }
  }

  async uploadCourse(zipPath) {
    // remote bundles only carry a bower.json stub per plugin, which must never be installed: plugins
    // are expected to be on the target already, and any still missing are quarantined
    const options = {
      ...(this.exportData.remote && { importPlugins: 'false', onMissingPlugins: 'quarantine' }),
      // run as a job and followed by polling, so a proxy's response timeout can't cut a slow import
      // short; a target without jobs just imports within the request, as before
      background: 'true'
    };
    const upload = await this.uploadInPieces(zipPath);
    if(!upload) return this.followImport(await this.uploadWhole(zipPath, options));
    try {
      const res = await Utils.request('adapt/import', {
        ...this.importData,
        method: 'POST',
        body: JSON.stringify({ uploadId: upload._id, ...options }),
        headers: { 'Content-Type': 'application/json' }
      });
      return await this.followImport(res);
    } catch(e) {
      // a successful import removes its upload; a failed one would sit on the server until it expired
      await Utils.request(`uploads/${upload._id}`, { ...this.importData, method: 'DELETE' }).catch(() => {});
      throw e;
    }
  }

  /**
   * Sends a course zip to the target in pieces (POST /api/uploads, then a PUT per piece), each no
   * bigger than the target's uploadChunkSize, so a course larger than a proxy in front of it accepts
   * in one request still arrives. A piece that fails is sent again from wherever the server says
   * the upload got to.
   * @param {String} zipPath
   * @return {Promise<Object|undefined>} The completed upload, or nothing if the target has no chunked uploads
   */
  async uploadInPieces(zipPath) {
    const size = fs.statSync(zipPath).size;
    let upload;
    try {
      ({ data: upload } = await Utils.request('uploads', {
        ...this.importData,
        method: 'POST',
        body: JSON.stringify({ type: 'courseimport', filename: path.basename(zipPath), size, mimetype: 'application/zip' }),
        headers: { 'Content-Type': 'application/json' }
      }));
    } catch(e) {
      // a target older than chunked uploads takes the course in one request
      if(e.code === 'ENDPOINT_NOT_FOUND' || e.status === 404) {
        debug('no chunked uploads on the target, sending the course in one request');
        return;
      }
      throw e;
    }
    const file = await fs.promises.open(zipPath, 'r');
    try {
      let failures = 0;
      while(!upload.isComplete) {
        const { received } = upload;
        const length = Math.min(upload.chunkSize, size - received);
        const piece = Buffer.alloc(length);
        await file.read(piece, 0, length, received);
        try {
          ({ data: upload } = await Utils.request(`uploads/${upload._id}?offset=${received}`, {
            ...this.importData,
            method: 'PUT',
            body: piece,
            headers: { 'Content-Type': 'application/octet-stream' }
          }));
          failures = 0;
          debug(`uploaded ${upload.received}/${size} bytes`);
          continue;
        } catch(e) {
          // the server has a different count than we thought (an earlier piece landed after all, or
          // a failed one was cut back): carry on from its count
          if(e.code === 'UPLOAD_OFFSET_MISMATCH' && Number.isInteger(e.data?.offset) && ++failures <= PIECE_RETRIES) {
            upload = { ...upload, received: e.data.offset };
            continue;
          }
          // no status means the connection dropped, so the piece may or may not have landed
          const isRetryable = e.status === undefined || e.status >= 500 || e.status === 408 || e.status === 429;
          if(!isRetryable || ++failures > PIECE_RETRIES) throw e;
          debug(`piece at ${received} failed (${e.message}), retrying`);
        }
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** (failures - 1)));
        // ask rather than assume how much arrived before trying again
        ({ data: upload } = await Utils.request(`uploads/${upload._id}`, this.importData));
      }
      return upload;
    } catch(e) {
      await Utils.request(`uploads/${upload._id}`, { ...this.importData, method: 'DELETE' }).catch(() => {});
      throw e;
    } finally {
      await file.close();
    }
  }

  // the whole zip in one multipart request, for a target without chunked uploads
  async uploadWhole(zipPath, options) {
    const form = new FormData();
    // openAsBlob streams from disk; older Node falls back to reading the zip into memory
    const file = fs.openAsBlob ? await fs.openAsBlob(zipPath) : new Blob([fs.readFileSync(zipPath)]);
    form.append('course', file, path.basename(zipPath));
    Object.entries(options).forEach(([k, v]) => form.append(k, v));
    return Utils.request('adapt/import', { ...this.importData, method: 'POST', body: form });
  }

  /**
   * Waits for an import to finish. A background import replies 202 with the job it runs as, which is
   * polled until it's done; any other reply is the finished import's summary
   * @param {Response} res The import request's response
   * @return {Promise<Object>} The import summary
   */
  async followImport(res) {
    if(res.status !== 202 || !res.data?.jobId) return res.data;
    const { jobId } = res.data;
    debug('import running as job', jobId);
    let failures = 0;
    for(;;) {
      await new Promise(resolve => setTimeout(resolve, JOB_POLL_INTERVAL));
      let job;
      try {
        ({ data: job } = await Utils.request(`jobs/${jobId}`, this.importData));
        failures = 0;
      } catch(e) {
        // a blip in polling isn't the import failing: it carries on on the server, so keep asking
        if((e.status === undefined || e.status >= 500) && ++failures <= JOB_POLL_RETRIES) {
          debug(`couldn't check import job ${jobId} (${e.message}), retrying`);
          continue;
        }
        throw Object.assign(new Error(`Lost track of import job ${jobId}, which may still finish on the target: ${e.message}`), { code: e.code });
      }
      if(job.status === 'running') continue;
      if(job.status === 'succeeded') return job.result?.summary ?? job.result;
      const error = job.result?.error;
      throw Object.assign(new Error(error ? `${error.code}: ${error.message}` : `Import ${job.status}${job.error ? `, ${job.error}` : ''}`), { code: error?.code ?? job.error, data: error?.data });
    }
  }

  /**
   * Warns about content the target kept but can't use: quarantined because its plugin isn't installed
   * @param {Object} course The exported course
   * @param {Object} summary The import summary
   */
  reportQuarantine(course, summary) {
    const { plugins = [], items = 0, absent = [] } = summary?.quarantined ?? {};
    if(plugins.length) {
      this.warn(course, `${items} item(s) quarantined, as their plugins aren't installed on the target: ${plugins.join(', ')}. Install them to migrate the content`);
    }
    if(absent.length) {
      this.warn(course, `Plugin(s) in neither the course nor the target: ${absent.join(', ')}. Their components are kept as best they can be, but an extension's settings are lost`);
    }
  }

  /**
   * Maps the legacy sharing fields onto the v1 course _access object:
   * _isShared -> _access.public, _shareWithUsers -> _access.users (see the v1
   * 4.0.0-data-backfill-course-access migration, which uses the same mapping).
   * Always returns a value, even for an unshared course: the course schema defaults
   * _access.public to true, so a course imported without _access is visible to everyone —
   * the opposite of the legacy default. The legacy fields themselves are deliberately not
   * sent; they're in no v1 schema, so the import sanitises them away.
   */
  getCourseAccess(course) {
    const shared = course._shareWithUsers ?? [];
    const users = shared.reduce((mapped, oldId) => {
      const newId = this.importData.maps.userIds[oldId.toString()];
      if(newId) mapped.push(newId.toString());
      else debug('dropping share with unknown user', oldId);
      return mapped;
    }, []);
    const dropped = shared.length - users.length;
    if(dropped) this.warn(course, `${dropped} of ${shared.length} shared user(s) couldn't be mapped and were dropped`);
    const access = { public: course._isShared === true, users };
    debug('access:', access);
    return access;
  }

  /**
   * Restores a course's original owner. The import API forces createdBy to the authenticated
   * user, so it can only be corrected with a follow-up patch (createdBy is honoured on write,
   * it's only defaulted when absent). Failure is logged rather than thrown: the course itself
   * has imported successfully by this point, and throwing would mark it for re-import.
   */
  async restoreCourseOwner(course, newCourseId) {
    if(!course.createdBy) {
      return debug('no createdBy exported for course', course._id);
    }
    if(!newCourseId) {
      return this.warn(course, `No course id returned by the API, owner '${course.createdBy}' not restored`);
    }
    // createdBy is exported as an email, but falls back to the raw user id if the export
    // couldn't resolve it (e.g. metadata written by a --no-courses run)
    // exports record the owner by login, which legacy didn't require to be an email address (e.g.
    // 'admin'), so match it against the users before falling back to treating it as an id
    const oldId = this.exportData.users.find(u => u.email.toLowerCase() === course.createdBy.toLowerCase())?._id ?? course.createdBy;
    const userId = oldId !== undefined && this.importData.maps.userIds[oldId.toString()];
    if(!userId) {
      return this.warn(course, `Couldn't map owner '${course.createdBy}', course will be owned by the importing user`);
    }
    try {
      await Utils.request(`content/${newCourseId}`, {
        ...this.importData,
        method: 'PATCH',
        body: JSON.stringify({ createdBy: userId.toString() }),
        headers: { 'Content-Type': 'application/json' }
      });
      log('success', 2, `Set owner to ${course.createdBy}`);
    } catch(e) {
      this.warn(course, `Failed to set owner to ${course.createdBy}, ${e.message}`);
    }
  }

  // v1 only imports the files an assets.json lists, so a hero that isn't also a course asset would be dropped
  async addToAssetsJson(zip, entries, entry, filename) {
    if(!entries.includes(entry)) return;
    const assetsJson = await zip.readJson(entry);
    if(assetsJson[filename]) return;
    assetsJson[filename] = { title: filename, description: filename };
    await zip.writeJson(entry, assetsJson);
  }

  async removeBlacklistedPlugins(zip, entries, courseDir, course) {
    const srcDir = path.posix.dirname(courseDir);
    const removed = [];
    for(const [type, plugins] of Object.entries(this.pluginBlacklist)) {
      for(const { name, reason } of plugins) {
        if(await zip.delete(`${srcDir}/${type}/${name}/*`)) removed.push({ name, reason });
      }
    }
    if(!removed.length) return;
    // recorded as a warning so the summary and import.json show what each course lost, and why
    this.warn(course, `Removed retired plugin(s): ${removed.map(({ name, reason }) => `${name} (${reason})`).join('; ')}`);
    const removedNames = removed.map(({ name }) => name);
    // a plugin left in _enabledPlugins but present in neither the import nor the target
    // fails the whole import with FW_IMPORT_MISSING_PLUGINS
    const configEntry = `${courseDir}/config.json`;
    if(!entries.includes(configEntry)) return;
    const config = await zip.readJson(configEntry);
    if(!Array.isArray(config._enabledPlugins)) return;
    const enabledPlugins = config._enabledPlugins.filter(p => !removedNames.includes(p));
    if(enabledPlugins.length === config._enabledPlugins.length) return;
    await zip.writeJson(configEntry, { ...config, _enabledPlugins: enabledPlugins });
    debug('de-listed blacklisted plugins from config._enabledPlugins', removedNames);
  }

  /**
   * Runs the local migration hacks (see lib/hacks) for the plugins this course includes, and writes
   * back only the content files they changed
   */
  async applyHacks(zip, entries, courseDir, course) {
    const srcDir = path.posix.dirname(courseDir);
    const hacks = this.hacks.filter(({ plugin }) => entries.some(e => e.startsWith(`${srcDir}/`) && e.slice(srcDir.length + 1).split('/')[1] === plugin));
    if(!hacks.length) return;
    // the same flat item list adapt-migrations gives a mutateContent task: config, then each language's content
    const files = [`${courseDir}/config.json`];
    entries.filter(e => e.startsWith(`${courseDir}/`) && e.endsWith('/course.json')).forEach(courseEntry => {
      const langDir = path.posix.dirname(courseEntry);
      if(path.posix.dirname(langDir) !== courseDir) return;
      CONTENT_FILES.forEach(f => files.push(`${langDir}/${f}`));
    });
    const loaded = [];
    for(const entry of files.filter(f => entries.includes(f))) {
      const data = await zip.readJson(entry);
      loaded.push({ entry, data, before: JSON.stringify(data) });
    }
    const content = loaded.flatMap(({ data }) => Array.isArray(data) ? data : [data]);
    const applied = [];
    for(const hack of hacks) {
      const before = JSON.stringify(content);
      await hack.mutateContent(content);
      if(JSON.stringify(content) !== before) applied.push(hack);
    }
    for(const { entry, data, before } of loaded) {
      if(JSON.stringify(data) !== before) await zip.writeJson(entry, data);
    }
    // recorded so the summary and import.json show which courses still rely on a local fix
    if(applied.length) this.warn(course, `Applied migration hack(s): ${applied.map(h => `${h.plugin} (${h.description})`).join('; ')}`);
  }

  /**
   * Builds a sample of the imported courses on the target (a preview build, which runs the whole
   * framework build but leaves nothing behind), to check they don't only import but also build
   * @param {Number|String} sampleSize How many courses to build, or 'all'
   * @return {Promise<Array<Object>>} A result per course built
   */
  async verifyCourses(sampleSize) {
    const { data: existing } = await Utils.requestAll('content/query', {
      ...this.importData,
      method: 'POST',
      body: JSON.stringify({ _type: 'course' }),
      headers: { 'Content-Type': 'application/json' }
    });
    const existingIds = new Set(existing.map(c => c._id.toString()));
    const idsByTitle = new Map();
    existing.forEach(c => idsByTitle.set(c.title.toString(), [...(idsByTitle.get(c.title.toString()) ?? []), c._id.toString()]));
    // by the id recorded at import, else by title for courses imported before ids were recorded
    const located = this.exportData.courses.map(course => {
      const recorded = this.importData.maps.courseIds?.[course._id];
      return { course, recorded, targetId: existingIds.has(String(recorded)) ? String(recorded) : idsByTitle.get(course.title.toString())?.[0] };
    });
    const candidates = located.filter(c => c.targetId);
    // an imported course given back to an owner who hasn't shared it can't be seen, so can't be built
    const hidden = located.filter(c => !c.targetId && c.recorded);
    if(hidden.length) {
      console.log(`${hidden.length} imported course(s) aren't visible to this token, so can't be verified: ${hidden.map(c => c.course.title).join(', ')}`);
    }
    const sample = sampleSize === 'all' ? candidates : shuffle(candidates).slice(0, Number(sampleSize));
    if(!sample.length) {
      console.log('No imported courses found on the target to verify');
      return [];
    }
    console.log(`Verifying ${sample.length} of ${candidates.length} imported courses build`);
    const results = [];
    for(const [i, { course, targetId }] of sample.entries()) {
      const progressStr = `${(i+1).toString().padStart(sample.length.toString().length, '0')}/${sample.length}`;
      console.log(`  - ${progressStr} Building ${targetId} ${course.title}`);
      const startTime = Date.now();
      const result = { courseId: course._id, courseTitle: course.title, targetId };
      try {
        const { data } = await Utils.request(`adapt/preview/${targetId}`, { ...this.importData, method: 'POST' });
        const missing = data?.missingAssets ?? [];
        Object.assign(result, { success: true, missingAssets: missing.map(a => a.title ?? a._id) });
        log('success', 2, `Build successful (${Math.round((Date.now() - startTime) / 1000)}s)`);
        // a preview builds without them, but a publish fails on them
        if(missing.length) this.warn(course, `Builds, but is missing ${missing.length} asset(s), which will fail a publish: ${result.missingAssets.join(', ')}`);
      } catch(e) {
        Object.assign(result, { success: false, error: e.message });
        log('fail', 2, `Build failed, ${e.message}`);
      }
      results.push(result);
    }
    this.importData.verification = { date: new Date().toISOString(), sampled: sample.length, of: candidates.length, results };
    await this.saveMetadata();
    console.log('');
    return results;
  }

  async saveMetadata() {
    return Utils.writeJson(path.join(this.importData.exportPath, 'import.json'), { ...this.importData, status: this.status });
  }
}

function log(type, indentLevel, message) {
  let icon = '';
  switch(type) {
    case 'success':
      icon = chalk.green('√');
      break;
    case 'fail':
      icon = chalk.red('×');
      break;
    case 'skip':
      icon = chalk.blue('~');
      break;
    case 'warn':
      icon = chalk.yellow('!');
      break;
    case 'error':
      icon = chalk.red('!');
      message = chalk.red(message);
  }
  console.log(`${' '.repeat(2*indentLevel)}${icon} ${message}`);
}

// the course's language folder, wherever the zip roots the framework (exports may nest it one level down)
// attempts after a failed piece of a chunked upload, before giving up on the course
const PIECE_RETRIES = 3;
// how often a background import's job is checked
const JOB_POLL_INTERVAL = 3000;
// consecutive failed checks of a background import's job, before giving up on following it
const JOB_POLL_RETRIES = 20;

const CONTENT_FILES = ['course.json', 'contentObjects.json', 'articles.json', 'blocks.json', 'components.json'];

/**
 * Loads every hack in lib/hacks, each named after the plugin it fixes
 * @return {Promise<Array<Object>>}
 */
async function loadHacks() {
  const dir = new URL('./hacks/', import.meta.url);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort();
  return Promise.all(files.map(async f => {
    const { default: hack } = await import(new URL(f, dir));
    if(typeof hack?.mutateContent !== 'function') throw new Error(`Migration hack ${f} doesn't export a mutateContent function`);
    return { ...hack, plugin: path.basename(f, '.js') };
  }));
}

// enough to tell an address from a bare login: v1 checks the rest
function isEmail(value) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value ?? ''));
}

function shuffle(items) {
  const shuffled = items.slice();
  for(let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function getLangDir(entries) {
  const entry = entries.find(e => /(^|\/)src\/course\/en\/course\.json$/.test(e));
  if(!entry) throw new Error('No src/course/en/course.json found in the course zip');
  return path.posix.dirname(entry);
}

// legacy roles, most senior first; anything unlisted ranks below them
const ROLE_PRIORITY = ['Super Admin', 'Tenant Admin', 'Product Manager', 'Course Creator', 'Authenticated User'];

function rolePriority(name) {
  const i = ROLE_PRIORITY.indexOf(name);
  return i === -1 ? ROLE_PRIORITY.length : i;
}

// legacy stored preset names HTML-escaped
function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
}

function hasValues(value) {
  if(value && typeof value === 'object') return Object.values(value).some(hasValues);
  return value !== undefined && value !== null && value !== '';
}

function debug(...args) {
  if(IS_DEBUG) console.log('DEBUG::', ...args);
}