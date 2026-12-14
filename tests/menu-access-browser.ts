import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {newSession,cookieName,adminCookieName} from '../server/auth.js';

const root=await mkdtemp(path.join(tmpdir(),'chokito-menu-browser-'));
const c=parseConfig({DATABASE_URL:'test',ELEVENLABS_API_KEY:'fake',ADMIN_PASSWORD:'test',APP_ORIGIN:'http://localhost',DATA_DIR:root});
const {db,engine}=await testDb();
const server=createApp(db,c,new ElevenLabs('fake',async()=>{throw new Error('No paid calls');})).listen(0,'127.0.0.1');
await new Promise<void>(resolve=>server.once('listening',resolve));
const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;c.APP_ORIGIN=origin;
const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
try {
  const adminSession=await newSession(db,{role:'admin',adminVersion:c.ADMIN_SESSION_VERSION});
  const context=await browser.newContext();await context.addCookies([{name:adminCookieName,value:adminSession.token,url:origin,httpOnly:true}]);
  const page=await context.newPage(),errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin+'/admin');await page.getByRole('heading',{name:'Administrar acessos',exact:true}).waitFor();
  await page.getByLabel('Usuário',{exact:true}).fill('selected-zap');await page.getByLabel('Senha',{exact:true}).fill('password');
  const create=page.locator('.admin-create').first();
  await create.getByRole('checkbox',{name:/^Clone de voz/}).uncheck();await create.getByRole('checkbox',{name:/^Vídeo/}).uncheck();
  const response=page.waitForResponse(r=>r.url().endsWith('/api/admin/users')&&r.request().method()==='POST');
  await page.getByRole('button',{name:'Criar acesso',exact:true}).click();const created=await response;assert.equal(created.status(),201);
  const saved=await created.json();assert.deepEqual(saved.menuAccess,{voice:false,zap:true,video:false});
  const userSession=await newSession(db,{role:'user',userId:saved.id});
  const userContext=await browser.newContext();await userContext.addCookies([{name:cookieName,value:userSession.token,url:origin,httpOnly:true}]);
  const userPage=await userContext.newPage();await userPage.goto(origin);
  await userPage.getByRole('heading',{name:'Zap',exact:true}).waitFor();
  assert.deepEqual(await userPage.getByRole('navigation',{name:'Menu principal'}).getByRole('button').allTextContents(),['Zap']);
  await page.locator('.admin-user').filter({hasText:'selected-zap'}).getByRole('button',{name:'Menus',exact:true}).click();
  const edit=page.getByRole('region',{name:'Alterar menus',exact:true});
  await edit.getByRole('checkbox',{name:/^Zap/}).uncheck();await edit.getByRole('checkbox',{name:/^Vídeo/}).check();
  await edit.getByRole('button',{name:'Salvar menus',exact:true}).click();
  await page.getByText('Menus salvos. O usuário verá a alteração ao entrar ou recarregar a página.',{exact:true}).waitFor();
  await userPage.reload();await userPage.getByRole('heading',{name:'Preparar ambiente',exact:true}).waitFor();
  assert.deepEqual(await userPage.getByRole('navigation',{name:'Menu principal'}).getByRole('button').allTextContents(),['Preparar ambiente','Criar vídeo','Foto falante','Vídeos']);
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await userContext.close();
  for(let mask=0;mask<8;mask++) {
    const menuAccess={voice:!!(mask&1),zap:!!(mask&2),video:!!(mask&4)},id=randomUUID();
    await db.query('INSERT INTO users(id,username,name,password_hash,menu_access) VALUES($1,$2,$2,$3,$4)',[id,'matrix'+mask,'unused',JSON.stringify(menuAccess)]);
    const session=await newSession(db,{role:'user',userId:id}),ctx=await browser.newContext();
    await ctx.addCookies([{name:cookieName,value:session.token,url:origin,httpOnly:true}]);
    const tab=await ctx.newPage();tab.on('pageerror',error=>errors.push(error.message));const requests:string[]=[];tab.on('request',req=>requests.push(new URL(req.url()).pathname));
    await tab.goto(origin);
    await tab.getByRole('heading',{name:menuAccess.voice?'Minhas vozes':menuAccess.zap?'Zap':menuAccess.video?'Preparar ambiente':'Nenhum menu disponível',exact:true}).waitFor();
    const expected=[...(menuAccess.voice?['Clonar Voz','Gerar áudio']:[]),...(menuAccess.zap?['Zap']:[]),...(menuAccess.video?['Preparar ambiente','Criar vídeo','Foto falante','Vídeos']:[])];
    assert.deepEqual(await tab.getByRole('navigation',{name:'Menu principal'}).getByRole('button').allTextContents(),expected);
    if(!menuAccess.voice) {assert.equal(requests.includes('/api/voices'),false);assert.equal(requests.includes('/api/jobs'),false);}
    await ctx.close();
  }
  assert.deepEqual(errors,[]);console.log('PASS: admin create/edit, persistent account choices, all eight menu combinations, safe landing page, no hidden voice polling, empty access and mobile layout.');
} finally {await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
